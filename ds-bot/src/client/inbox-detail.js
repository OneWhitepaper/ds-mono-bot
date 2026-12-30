import { createElement as h, useEffect, useRef, useState } from 'react'
import { ChevronLeftIcon, ChevronRightIcon } from './icons.js'
import { t, hostText } from './i18n.js'
import { clockLabel } from './text.js'
import { inboxTag } from '../shared/inbox-text.js'
import { conversationsOf } from './sources.js'
import { agentSessionOwner } from './agent-work-model.js'
import { isInboxOnlySecret } from './inbox-summary.js'

const rowKey = row => JSON.stringify([row.id, row.roomId, row.botId, row.agentId, row.agentId ? row.sessionId : undefined])
const failureText = error => error?.message ?? String(error)
const focused = () => typeof document !== 'undefined' && document.visibilityState !== 'hidden' && document.hasFocus?.() !== false

export function InboxDetail({ row, roster, actions, onBack, onOpen, onRead, onUnread, onPrevious, onNext, renderAction }) {
  const key = rowKey(row)
  const sourceKey = JSON.stringify([key, row.sessionId])
  const [context, setContext] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [draft, setDraft] = useState({ key, text: '' })
  const [sending, setSending] = useState(null)
  const [readSaving, setReadSaving] = useState(null)
  const [sent, setSent] = useState(null)
  const request = useRef(0)
  const inFlight = useRef(false)
  const selected = useRef(key)
  const heldUnread = useRef(null)
  const readBoundary = useRef(null)
  const readInFlight = useRef(null)
  const cancelRead = useRef(null)
  const callbacks = useRef({ row, onRead })
  if (selected.current !== key) {
    selected.current = key
    heldUnread.current = null
    readBoundary.current = null
  }
  callbacks.current = { row, onRead }
  const currentContext = context?.key === sourceKey ? context.value : null
  const text = draft.key === key ? draft.text : ''
  const bot = (roster.bots ?? []).find(candidate => candidate.id === row.botId)
  const room = (roster.rooms ?? []).find(candidate => candidate.id === row.roomId)
  const agent = row.agentId ? agentSessionOwner(roster, row.sessionId, row.agentId) : undefined
  const conversation = bot && conversationsOf(bot).find(candidate => candidate.id === row.conversation?.id || candidate.sessionId === row.sessionId || (candidate.parts ?? []).includes(row.sessionId))
  const sourceExists = Boolean(row.roomId ? room : agent ?? bot)
  const inboxOnly = isInboxOnlySecret(roster, row)
  const readable = !inboxOnly && Boolean(row.roomId ? room : agent ?? (bot && conversation))
  const canOpenSource = !inboxOnly && (readable || Boolean(row.kind && !row.resolvedAt && sourceExists))
  const archived = row.archived === true || row.conversation?.archived === true || conversation?.archived === true
  const target = row.roomId ?? row.sessionId
  const canReply = readable && !agent && Boolean(target) && !roster.readOnly && !archived && row.taskId === undefined && typeof actions.send === 'function'
  const title = row.title || room?.name || agent?.name || bot?.name || t('Conversation')
  const busy = sending === key
  const readKey = JSON.stringify([sourceKey, row.turn ?? -1])
  const currentReadKey = useRef(readKey)
  currentReadKey.current = readKey
  const persistRead = (current, boundary, ownerKey, save) => {
    if (readInFlight.current?.boundary === boundary) return readInFlight.current.promise
    cancelRead.current?.()
    setReadSaving(boundary)
    setError('')
    const operation = { boundary, promise: null }
    operation.promise = Promise.resolve().then(() => save?.(current)).then(() => {
      if (selected.current === ownerKey && currentReadKey.current === boundary) readBoundary.current = boundary
      return true
    }, failure => {
      if (selected.current === ownerKey && currentReadKey.current === boundary) {
        readBoundary.current = null
        setError(failureText(failure))
      }
      return false
    }).finally(() => {
      if (readInFlight.current === operation) readInFlight.current = null
      setReadSaving(previous => previous === boundary ? null : previous)
    })
    readInFlight.current = operation
    return operation.promise
  }

  useEffect(() => {
    const mine = ++request.current
    setLoading(true)
    setContext(null)
    setError('')
    if (!readable || typeof actions.inboxContext !== 'function') {
      setContext({ key: sourceKey, value: { messages: [], unavailable: true } })
      setLoading(false)
      return undefined
    }
    Promise.resolve().then(() => actions.inboxContext(row)).then(value => {
      if (mine !== request.current) return
      setContext({ key: sourceKey, value: { ...value, messages: Array.isArray(value?.messages) ? value.messages : [] } })
      setLoading(false)
    }, failure => {
      if (mine !== request.current) return
      setError(failureText(failure))
      setLoading(false)
    })
    return () => { request.current += 1 }
  }, [key, sourceKey, row.turn, reload, readable])

  useEffect(() => {
    if (!row.unread || loading || error || !readable || roster.readOnly || heldUnread.current === key || readBoundary.current === readKey) return undefined
    let timer
    const cancel = () => { clearTimeout(timer); timer = undefined }
    const arm = () => {
      cancel()
      if (!focused() || heldUnread.current === key || readBoundary.current === readKey || readInFlight.current?.boundary === readKey) return
      timer = setTimeout(() => {
        if (!focused() || heldUnread.current === key || selected.current !== key) return
        const { row: current, onRead: read } = callbacks.current
        void persistRead(current, readKey, key, read)
      }, 2000)
    }
    cancelRead.current = cancel
    arm()
    window.addEventListener('focus', arm)
    window.addEventListener('blur', cancel)
    document.addEventListener('visibilitychange', arm)
    return () => {
      cancel()
      window.removeEventListener('focus', arm)
      window.removeEventListener('blur', cancel)
      document.removeEventListener('visibilitychange', arm)
      if (cancelRead.current === cancel) cancelRead.current = null
    }
  }, [key, readKey, row.unread, loading, error, readable, roster.readOnly])

  const send = async event => {
    event.preventDefault()
    const message = text.trim()
    if (!canReply || !message || inFlight.current) return
    inFlight.current = true
    setSending(key)
    setError('')
    try {
      await actions.send(target, message)
      if (selected.current !== key) return
      setDraft(previous => previous.key === key && previous.text === text ? { key, text: '' } : previous)
      setSent(key)
      setReload(value => value + 1)
    } catch (failure) {
      if (selected.current === key) setError(failureText(failure))
    } finally {
      inFlight.current = false
      setSending(null)
    }
  }
  const unread = async () => {
    heldUnread.current = key
    cancelRead.current?.()
    try {
      if (readInFlight.current?.boundary === readKey) await readInFlight.current.promise
      await onUnread?.(row)
      if (selected.current === key) onBack?.()
    } catch (failure) {
      if (selected.current === key) setError(failureText(failure))
    }
  }
  const markRead = () => {
    if (!row.unread || !readable || roster.readOnly) return
    heldUnread.current = null
    void persistRead(row, readKey, key, onRead)
  }
  const open = message => {
    Promise.resolve().then(() => onOpen?.(row, message)).catch(failure => {
      if (selected.current === key) setError(failureText(failure))
    })
  }
  const messages = currentContext?.messages ?? []
  const sender = message => message.who === 'You' && message.role === 'prompt' ? t('You')
    : !message.who || (message.who === 'Bot' && !(roster.bots ?? []).some(candidate => candidate.name === message.who)) ? t('Bot') : message.who
  return h('section', { className: 'bt-ib-reading', 'aria-label': t('Inbox detail'), 'data-detail-id': row.id },
    h('div', { className: 'bt-ib-detail-nav' },
      h('button', { type: 'button', className: 'bt-ib-link', onClick: onBack }, h(ChevronLeftIcon), t('Back to inbox')),
      h('span', { className: 'bt-ib-detail-nav-spacer' }),
      h('button', { type: 'button', className: 'bt-round', 'aria-label': t('Previous item'), title: t('Previous item'), disabled: !onPrevious, onClick: onPrevious }, h(ChevronLeftIcon)),
      h('button', { type: 'button', className: 'bt-round', 'aria-label': t('Next item'), title: t('Next item'), disabled: !onNext, onClick: onNext }, h(ChevronRightIcon))),
    h('div', { className: 'bt-ib-detail-head' },
      h('h3', null, title),
      h('div', { className: 'bt-ib-detail-meta' },
        row.kind ? h('span', null, t(inboxTag(row))) : null,
        row.resolvedAt ? h('span', null, `${t('No longer waiting')} · ${clockLabel(row.resolvedAt)}`) : null,
        row.botId && row.title && bot?.name !== title ? h('span', null, bot?.name) : null),
      h('div', { className: 'bt-ib-detail-tools' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => open(), disabled: !canOpenSource }, t('Open in chat')),
        row.unread && onRead ? h('button', { type: 'button', className: 'bt-ib-link', disabled: !readable || Boolean(roster.readOnly) || readSaving === readKey, onClick: markRead }, t('Mark as read')) : null,
        onUnread ? h('button', { type: 'button', className: 'bt-ib-link', disabled: !readable || Boolean(roster.readOnly), onClick: () => { void unread() } }, t('Mark as unread')) : null)),
    row.resolvedAt ? h('p', { className: 'bt-note bt-ib-detail-resolved' }, t('This item is no longer waiting. Open the conversation to review its outcome.')) : renderAction?.(row),
    h('div', { className: 'bt-ib-detail-context', 'aria-label': t('Conversation context'), 'aria-busy': loading },
      loading ? h('p', { className: 'bt-note', role: 'status' }, t('Loading…')) : null,
      !loading && !error && messages.length === 0 ? h('p', { className: 'bt-note' }, t(!readable && canOpenSource ? 'Open in chat to continue.' : 'No saved messages are available here. Open the conversation to continue.')) : null,
      messages.map((message, index) => h('article', { key: `${message.sessionId ?? row.sessionId}:${message.seq ?? index}`, className: 'bt-ib-detail-message' },
        h('div', { className: 'bt-ib-detail-message-head' },
          h('span', null, sender(message)),
          Number.isFinite(message.time) ? h('time', { dateTime: new Date(message.time).toISOString() }, clockLabel(message.time)) : null,
          Number.isInteger(message.seq) || Number.isInteger(message.turn) || typeof message.messageId === 'string' ? h('button', { type: 'button', className: 'bt-ib-link', onClick: () => open(message), 'aria-label': t('Open message in chat') }, t('Open')) : null),
        h('div', { className: 'bt-ib-detail-text' }, message.text))),
      currentContext?.exact === false ? h('p', { className: 'bt-note' }, t('The original message is unavailable. Nearby saved messages are shown.')) : null),
    error ? h('div', { className: 'bt-ib-detail-error', role: 'alert' }, h('span', null, hostText(error)),
      !currentContext ? h('button', { type: 'button', className: 'bt-ib-link', onClick: () => setReload(value => value + 1) }, t('Retry')) : null) : null,
    canReply ? h('form', { className: 'bt-ib-detail-reply', onSubmit: event => { void send(event) } },
      h('label', null, t('Reply in this conversation'),
        h('textarea', { value: text, rows: 3, 'aria-label': t('Reply in this conversation'), placeholder: t('Write a reply…'), disabled: busy,
          onChange: event => { setDraft({ key, text: event.target.value }); setSent(null) } })),
      h('div', { className: 'bt-ib-detail-reply-foot' },
        h('span', { className: 'bt-note', role: 'status' }, sent === key ? t('Reply sent') : ''),
        h('button', { type: 'submit', className: 'bt-soft bt-soft-sm', disabled: busy || !text.trim() || sending !== null }, t(busy ? 'Sending…' : 'Send reply'))))
      : h('p', { className: 'bt-note bt-ib-detail-reply-disabled' }, t(roster.readOnly ? 'This team is read-only.' : !canOpenSource ? 'This conversation is no longer available.' : archived ? 'This conversation is archived.' : 'Open in chat to continue.')))
}

export const INBOX_DETAIL_CSS = `
.bt-ib-reading{display:flex;flex-direction:column;gap:16px;min-width:0}
.bt-ib-detail-nav,.bt-ib-detail-tools{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.bt-ib-detail-nav-spacer{flex:1}
.bt-ib-detail-head{display:flex;flex-direction:column;gap:8px;min-width:0}
.bt-ib-detail-head h3{margin:0;font-size:15px;line-height:20px;font-weight:600;overflow-wrap:anywhere;color:var(--bt-ink)}
.bt-ib-detail-meta{display:flex;gap:8px;flex-wrap:wrap;font-size:12px;line-height:16px;color:var(--bt-ink-2)}
.bt-ib-detail-resolved{margin:0}
.bt-ib-detail-context{display:flex;flex-direction:column;gap:12px;min-width:0}
.bt-ib-detail-message{min-width:0;padding-top:12px;border-top:1px solid var(--bt-line)}
.bt-ib-detail-message-head{display:flex;align-items:center;gap:8px;min-height:28px;font-size:12px;line-height:16px;color:var(--bt-ink-2)}
.bt-ib-detail-message-head>span{flex:1;min-width:0;overflow-wrap:anywhere}
.bt-ib-detail-message-head time{font-size:11px;line-height:16px;color:var(--bt-ink-3)}
.bt-ib-detail-text{white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;line-height:20px;color:var(--bt-ink)}
.bt-ib-detail-error{display:flex;flex-wrap:wrap;align-items:center;gap:8px;color:var(--bt-danger);font-size:12px;line-height:16px;overflow-wrap:anywhere}
.bt-ib-detail-reply{display:flex;flex-direction:column;gap:8px;padding-top:12px;border-top:1px solid var(--bt-line)}
.bt-ib-detail-reply label{display:flex;flex-direction:column;gap:6px;font-size:12px;line-height:16px;color:var(--bt-ink-2)}
.bt-ib-detail-reply textarea{width:100%;box-sizing:border-box;min-height:80px;resize:vertical;padding:8px 12px;border:1px solid var(--bt-line);border-radius:12px;background:var(--bt-card);color:var(--bt-ink);font:inherit;font-size:14px;line-height:22px}
.bt-ib-detail-reply textarea:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-ib-detail-reply-foot{display:flex;align-items:center;justify-content:space-between;gap:8px}
.bt-ib-detail-reply-disabled{margin:0}
`
