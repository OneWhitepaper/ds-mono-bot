// The inbox: one place for everything across Bots and group chats that waits on the
// user. The host derives the list (src/host/inbox.js) and every surface reads it: the
// sidebar entry, this page, the sidebar's marks and the notifications.
// Each waiting item renders directly as one flat, actionable card in a single column
// so the user can triage top-to-bottom without opening a second view or nesting boxes.
import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { useOptionKeys } from 'deep-view/react'
import { BotAvatar, RoomAvatar } from './mark.js'
import { Segmented } from './motion.js'
import { ESCAPE_PRIORITY, useEscape } from './overlay-hooks.js'
import { CheckIcon, ChevronRightIcon, CloseIcon } from './icons.js'
import { Elapsed } from './cells.js'
import { ApprovalCard, ComputerAppApprovalCard } from './member-status.js'
import { PendingQuestion } from './questions.js'
import { PendingView } from './widget-cell.js'
import { SecretCard } from './secret-card.js'
import { ConnectorCard, MailSendCard } from './connectors.js'
import { PendingHandoff } from './handoff-card.js'
import { PendingComputerHandoff } from './computer.js'
import { WorkPauseCard } from './work-pause-card.js'
import { AgentWorkCard } from './agent-work.js'
import { agentSessionOwner, inboxSourceKey } from './agent-work-model.js'
import { MoMoMark } from './brand.js'
import { ProposalCard } from './learning-card.js'
import { sendsOnEnter } from './enter-key.js'
import { currentPart } from './text.js'
import { inboxConversations } from './inbox-model.js'
import { filterInbox, inboxHistory, inboxOverview } from './inbox-filter.js'
import { InboxDetail, INBOX_DETAIL_CSS } from './inbox-detail.js'
import { t } from './i18n.js'
import { INBOX_SECTIONS, inboxSummary, inboxTag } from './inbox-text.js'

const NONE = Object.freeze([])
const useNothing = () => undefined
const noop = () => {}

// While the inbox covers the chat and stacks multiple items in one view, bare
// document-wide option letters (A/B/C) would be ambiguous across cards or could
// answer a covered chat behind the inbox. Holding two leases on the shared
// useOptionKeys registry keeps its count >= 2 so neither hints nor listeners fire
// (without calling preventDefault on letter keys) until the inbox unmounts.
function OptionKeyGuard() {
  const emptyRef = useRef(null)
  useOptionKeys(1, noop, emptyRef)
  useOptionKeys(1, noop, emptyRef)
  return null
}

/** The host's list, or none while it has not answered yet. */
export const inboxItems = roster => (Array.isArray(roster?.inbox?.items) ? roster.inbox.items : NONE)

// An item stops the chat it was asked in until the user answers; one from a background
// task, a proposal or something to fix does not stop the chat itself.
const blocks = item => item.group === 'decide' && item.taskId === undefined

/**
 * What waits in one chat, for the sidebar's marks: in a Bot's own chat (`botId`) or in
 * a group chat (`roomId`). `blocking` is the first item that stops it, `deferred` the
 * first that does not; the host's order puts the longest wait first.
 */
export function waitsOf(roster, { botId, roomId }) {
  const items = inboxItems(roster).filter(item => (roomId !== undefined ? item.roomId === roomId : item.roomId === undefined && item.botId === botId))
  return { blocking: items.find(blocks), deferred: items.find(item => !blocks(item)), any: items.length > 0 }
}

const LINES = {
  approval: 'Waiting for your approval', computer: 'Waiting for your approval', secret: 'Waiting for your approval',
  connector: 'Waiting for your approval', mail: 'Waiting for your approval', learning: 'Waiting for your approval',
  question: 'Waiting for your answer', view: 'Waiting for your answer',
  paused: 'Paused', 'room-paused': 'Paused',
}
/** The row's line for an item that waits, or null. */
export const waitLineOf = item => (item === undefined ? null : t(LINES[item.kind] ?? (item.group === 'fix' ? 'Needs a fix' : 'Waiting for you')))

// Original stroke-only tray on the 20 × 20 canvas (ui-standard §7).
export function InboxIcon({ size = 16 }) {
  return h('svg', { width: size, height: size, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: 'M3.5 11.5L5.2 4.8A1.5 1.5 0 0 1 6.65 3.7h6.7a1.5 1.5 0 0 1 1.45 1.1l1.7 6.7' }),
    h('path', { d: 'M3.5 11.5h3.6l1.1 2h3.6l1.1-2h3.6v3.3a1.5 1.5 0 0 1-1.5 1.5H5a1.5 1.5 0 0 1-1.5-1.5v-3.3z' }))
}

export function InboxEntry({ roster, open, rail, actions }) {
  const count = roster?.inbox?.count ?? 0
  const label = count > 0 ? t('Inbox, {count} waiting for you', { count }) : t('Inbox')
  const toggle = () => (open ? actions.closeInbox?.() : actions.openInbox?.())
  return h('button', {
    type: 'button', className: rail ? 'bt-round bt-ib-trigger' : 'bt-row bt-ib-trigger bt-ib-nav', 'aria-label': label, title: label,
    'aria-current': open ? 'page' : undefined, 'data-has': count > 0 || undefined, 'data-rail': rail || undefined, onClick: toggle,
  },
  h(InboxIcon, { size: 16 }),
  rail ? null : h('span', { className: 'bt-row-title' }, t('Inbox')),
  count > 0 ? h('span', { className: 'bt-ib-badge', 'aria-hidden': true }, count > 99 ? '99+' : String(count)) : null)
}

// Resolve whether this item renders its own actionable card/step here (as opposed to
// falling back to the single Open-in-chat prompt), so the header never duplicates it.
function hasOwnAction(item, bot, roster, hooks) {
  switch (item.kind) {
    case 'approval': return Boolean(bot && hooks.approvals.some(entry => entry.id === item.ref))
    case 'computer': return Boolean(bot && hooks.asks[item.ref])
    case 'question': return Boolean(roster.questions?.[item.sessionId])
    case 'view': return Boolean(roster.views?.[item.sessionId])
    case 'secret': return Boolean(bot && (roster.secretRequests?.[item.botId] ?? []).some(entry => entry.id === item.ref))
    case 'connector': return Boolean(bot && (roster.connectorRequests?.[item.botId] ?? []).some(entry => entry.id === item.ref))
    case 'mail': return Boolean(bot && (roster.mailRequests?.[item.botId] ?? []).some(entry => entry.id === item.ref))
    case 'handoff': return Boolean(bot && (item.surface === 'computer' ? hooks.computerHolds[item.botId] : hooks.browserHolds[item.botId]))
    case 'paused': return hooks.paused.some(entry => entry.id === item.ref)
    case 'agent-work': return hooks.agentDelegations.some(entry => entry.id === item.ref && entry.requester?.sessionId === item.sessionId)
    case 'room-paused':
    case 'blocked': return true
    case 'learning': return (roster.learning?.[item.botId] ?? []).some(entry => entry.id === item.ref)
    default: return false
  }
}

// A card asked in a group lives in that group's chat, not in the member's own.
function openItem(item, actions, keepOpen = false) {
  if (item.roomId !== undefined) {
    actions.openSession(item.roomId)
    if (!keepOpen || item.taskId !== undefined || item.kind === 'approval' || item.kind === 'computer' || item.kind === 'goal') actions.closeInbox?.()
    if (item.taskId !== undefined) actions.openTaskDeck?.(item.roomId, item.taskId)
    else if (item.kind === 'approval' || item.kind === 'computer') actions.openApproval?.(item.roomId)
    else if (item.kind === 'goal') actions.openGoal?.(item.roomId)
  } else if (item.botId !== undefined) {
    actions.openSession(item.taskId === undefined ? (item.sessionId ?? item.botId) : item.botId)
    if (!keepOpen || item.taskId !== undefined) actions.closeInbox?.()
    if (item.taskId !== undefined) actions.openTaskDeck?.(item.botId, item.taskId)
  } else if (item.agentId !== undefined && item.sessionId) {
    actions.openSession(item.sessionId)
    if (!keepOpen) actions.closeInbox?.()
  } else {
    actions.closeInbox?.()
  }
}

function ItemAvatar({ item, bot, room, roster, size = 20 }) {
  if (item.agentId && agentSessionOwner(roster, item.sessionId, item.agentId)) return h(MoMoMark, { size })
  if (bot && !(item.kind === 'room-paused' || item.kind === 'goal')) {
    return h(BotAvatar, { bot, size, badge: false, live: false })
  }
  if (room) return h(RoomAvatar, { room, roster, size })
  return h('span', { className: 'bt-ib-noface', style: { width: size, height: size } })
}

// The chat's own card rendered flat inside the single item surface (zero nested chrome).
function ItemBody({ item, bot, summary, roster, actions, hooks, keepOpen }) {
  const [busy, setBusy] = useState(false)
  const inFlightRef = useRef(null)
  const run = (make) => {
    if (inFlightRef.current) return inFlightRef.current
    setBusy(true)
    const pending = Promise.resolve().then(make)
      .catch(error => actions.reportError?.(error, 'inbox'))
      .finally(() => { inFlightRef.current = null; setBusy(false) })
    inFlightRef.current = pending
    return pending
  }
  const open = () => openItem(item, actions, keepOpen)
  const compact = (label, onClick, disabled = false) => h('div', { className: 'bt-ib-compact' },
    h('span', { className: 'bt-ib-compact-text' }, summary),
    h('button', { type: 'button', className: 'bt-send bt-ib-btn', disabled, onClick }, t(label)))
  // Guard synchronous double-clicks on approval buttons (returning the in-flight promise
  // so ApprovalCard keeps its disabled state until settled) and ensure browser/computer
  // takeover dismisses the inbox pane (z 44) before revealing the right panel (z 40).
  const guardedActions = {
    ...actions,
    answerApproval: (id, choice) => run(() => actions.answerApproval(id, choice)),
    computerAppAnswer: (id, choice) => run(() => actions.computerAppAnswer(id, choice)),
    ...(bot ? {
      openBrowser: (id) => {
        actions.openSession?.(bot.id)
        actions.closeInbox?.()
        return actions.openBrowser?.(id)
      },
      showDetails: (id, tab) => {
        actions.openSession?.(bot.id)
        actions.closeInbox?.()
        return actions.showDetails?.(id, tab)
      },
    } : {}),
  }
  switch (item.kind) {
    case 'agent-work': {
      const work = hooks.agentDelegations.find(entry => entry.id === item.ref && entry.requester?.sessionId === item.sessionId)
      return work ? h(AgentWorkCard, { key: `${item.sessionId}:${work.id}`, work, sessionId: item.sessionId, readOnly: Boolean(roster.readOnly), actions, inline: true }) : compact('Open in chat', open)
    }
    case 'approval': {
      const approval = hooks.approvals.find(entry => entry.id === item.ref)
      return approval && bot
        ? h(ApprovalCard, { approval, bot, actions: guardedActions })
        : compact('Open in chat', open)
    }
    case 'computer': {
      const ask = hooks.asks[item.ref]
      return ask && bot
        ? h(ComputerAppApprovalCard, { ask, bot, actions: guardedActions })
        : compact('Open in chat', open)
    }
    case 'question': {
      const question = roster.questions?.[item.sessionId]
      return question ? h(PendingQuestion, { sessionId: item.sessionId, question, actions, inline: true, enterToSend: sendsOnEnter(roster.prefs) }) : compact('Open in chat', open)
    }
    case 'view': {
      const view = roster.views?.[item.sessionId]
      return view ? h(PendingView, { sessionId: item.sessionId, view, actions, inline: true }) : compact('Open in chat', open)
    }
    case 'secret': {
      const request = (roster.secretRequests?.[item.botId] ?? []).find(entry => entry.id === item.ref)
      return request && bot ? h(SecretCard, { sessionId: request.sessionId ?? currentPart(bot), bot, request, roster, actions, inline: true }) : compact('Open in chat', open)
    }
    case 'connector': {
      const request = (roster.connectorRequests?.[item.botId] ?? []).find(entry => entry.id === item.ref)
      return request && bot ? h(ConnectorCard, { sessionId: request.sessionId ?? currentPart(bot), bot, request, roster, actions, inline: true }) : compact('Open in chat', open)
    }
    case 'mail': {
      const request = (roster.mailRequests?.[item.botId] ?? []).find(entry => entry.id === item.ref)
      return request && bot ? h(MailSendCard, { sessionId: request.sessionId ?? currentPart(bot), bot, request, roster, actions, inline: true }) : compact('Open in chat', open)
    }
    case 'handoff': {
      if (!bot) return compact('Open in chat', open)
      if (item.surface === 'computer') {
        const hold = hooks.computerHolds[item.botId]
        return hold ? h(PendingComputerHandoff, { sessionId: item.sessionId ?? currentPart(bot), bot, hold, actions: guardedActions, inline: true }) : compact('Open in chat', open)
      }
      const hold = hooks.browserHolds[item.botId]
      return hold ? h(PendingHandoff, { sessionId: item.sessionId ?? currentPart(bot), bot, hold, hooks: hooks.browser, actions: guardedActions, inline: true }) : compact('Open in chat', open)
    }
    case 'paused': {
      const work = hooks.paused.find(entry => entry.id === item.ref)
      return work ? h(WorkPauseCard, { work, roster, actions, inline: true }) : compact('Open in chat', open)
    }
    case 'room-paused':
      return compact('Continue', () => void run(() => actions.resumeRoomPause(item.roomId)), busy)
    // The chat's own failure card holds every fix (a key, a sign-in, another model).
    case 'blocked':
      return compact('Retry', () => void run(() => actions.resume(item.botId)), busy)
    case 'learning': {
      const proposal = (roster.learning?.[item.botId] ?? []).find(entry => entry.id === item.ref)
      return proposal ? h(ProposalCard, { proposal, actions, onFailure: () => {}, onResolved: () => {} }) : compact('Open in chat', open)
    }
    default:
      return compact('Open in chat', open)
  }
}

function TriageCard({ item, gone, roster, actions, hooks, itemRef, keepOpen, onDetail }) {
  const bot = item.botId === undefined ? undefined : roster.byId?.[item.botId]
  const room = item.roomId === undefined ? undefined : roster.roomsById?.[item.roomId]
  const agent = item.agentId ? agentSessionOwner(roster, item.sessionId, item.agentId) : undefined
  const who = [bot?.name, room?.name, agent?.name].filter(Boolean).join(' · ')
  const summary = inboxSummary(item, t, id => roster.byId?.[id]?.name)
  const showOpenLink = !gone && hasOwnAction(item, bot, roster, hooks)
  return h('article', {
    ref: itemRef,
    tabIndex: gone ? undefined : -1,
    className: 'bt-ib-row',
    'data-item-id': item.id,
    'data-gone': gone || undefined,
  },
  h('div', { className: 'bt-ib-bar' },
    h('span', { className: 'bt-ib-who' },
      h(ItemAvatar, { item, bot, room, roster, size: 20 }),
      who ? h('span', { className: 'bt-ib-name' }, who) : null,
      who ? h('span', { className: 'bt-ib-sep', 'aria-hidden': true }, '·') : null,
      h('span', { className: 'bt-ib-kind', 'data-group': item.group }, t(inboxTag(item))),
      !gone && item.at > 0 ? h('span', { className: 'bt-ib-sep', 'aria-hidden': true }, '·') : null,
      !gone && item.at > 0 ? h(Elapsed, { at: item.at, className: 'bt-ib-time', dot: false }) : null),
    gone
      ? h('span', { className: 'bt-ib-ok' }, h(CheckIcon), t('Handled'))
      : h('span', { className: 'bt-ib-head-actions' },
          onDetail ? h('button', { type: 'button', className: 'bt-ib-link', onClick: onDetail }, t('Details')) : null,
          showOpenLink ? h('button', { type: 'button', className: 'bt-ib-link', onClick: () => openItem(item, actions, keepOpen) },
            t('Open in chat'), h(ChevronRightIcon)) : null)),
  gone
    ? h('div', { className: 'bt-ib-gone-summary' }, summary || who)
    : h('div', { className: 'bt-ib-detail' },
        h(ItemBody, { item, bot, summary, roster, actions, hooks, keepOpen })))
}

// An answered item shows a quiet Handled strip for a brief grace period before leaving
// so the next item does not jump away under the pointer.
const GONE_MS = 900
function useLeaving(items) {
  const [gone, setGone] = useState(() => new Map())
  const last = useRef(items)
  const timers = useRef(new Set())
  useEffect(() => () => { for (const timer of timers.current) clearTimeout(timer) }, [])
  const ids = new Set(items.map(item => item.id))
  const leftNow = last.current.filter(item => !ids.has(item.id))
  const effective = (() => {
    const back = [...gone.keys()].filter(id => ids.has(id))
    if (back.length === 0 && leftNow.length === 0) return gone
    const next = new Map(gone)
    for (const id of back) next.delete(id)
    for (const item of leftNow) next.set(item.id, item)
    return next
  })()
  useEffect(() => {
    const currentIds = new Set(items.map(item => item.id))
    const left = last.current.filter(item => !currentIds.has(item.id))
    last.current = items
    // One that is back (its answer failed) is not leaving any more.
    setGone((current) => {
      const back = [...current.keys()].filter(id => currentIds.has(id))
      if (back.length === 0 && left.length === 0) return current
      const next = new Map(current)
      for (const id of back) next.delete(id)
      for (const item of left) next.set(item.id, item)
      return next
    })
    if (left.length === 0) return
    const timer = setTimeout(() => {
      timers.current.delete(timer)
      setGone((current) => {
        const next = new Map(current)
        for (const item of left) if (next.get(item.id) === item) next.delete(item.id)
        return next
      })
    }, GONE_MS)
    timers.current.add(timer)
  }, [items])
  return effective
}

function Empty({ text }) {
  return h('div', { className: 'bt-ib-empty' },
    h('span', { className: 'bt-ib-empty-mark', 'aria-hidden': true }, h(InboxIcon, { size: 22 })),
    h('span', { className: 'bt-ib-empty-text' }, text))
}

const STATE_TEXT = { waiting: 'Waiting for you', working: 'Working', unread: 'Unread', finished: 'Finished' }

function ConversationRow({ entry, roster, onDetail, onOpen, onRead, itemRef }) {
  const title = entry.room ? entry.room.name : entry.title && entry.title !== 'Main conversation' && entry.title !== 'Main'
    ? `${entry.bot?.name ?? entry.name} · ${entry.title === 'New conversation' ? t('New conversation') : entry.title}`
    : entry.bot?.name ?? entry.name
  return h('article', { className: 'bt-ib-row bt-ib-conversation', 'data-item-id': `reply:${entry.key ?? entry.id}` },
    h('button', { ref: itemRef, type: 'button', className: 'bt-ib-reply-row', onClick: onDetail },
      entry.bot ? h(BotAvatar, { bot: entry.bot, size: 28, badge: false, live: false }) : entry.agent ? h(MoMoMark, { size: 28 }) : h(RoomAvatar, { room: entry.room, roster, size: 28 }),
      h('span', { className: 'bt-ib-copy' },
        h('span', { className: 'bt-ib-reply-head' },
          h('span', { className: 'bt-ib-reply-top' },
            entry.unread ? h('span', { className: 'bt-ib-unread-dot', 'aria-hidden': true }) : null,
            h('span', { className: 'bt-ib-name' }, title)),
          entry.at > 0 ? h(Elapsed, { at: entry.at, className: 'bt-ib-time', dot: false }) : null),
        entry.preview ? h('span', { className: 'bt-ib-preview' }, entry.kind ? t(entry.preview) : entry.preview) : null),
      h('span', { className: 'bt-ib-go', 'aria-hidden': true }, h(ChevronRightIcon))),
    h('div', { className: 'bt-ib-row-foot' },
      h('span', { className: 'bt-ib-time' }, t(entry.resolvedAt ? 'No longer waiting' : STATE_TEXT[entry.state] ?? 'Conversation')),
      h('span', { className: 'bt-ib-head-actions' },
        entry.unread && onRead ? h('button', { type: 'button', className: 'bt-ib-link', onClick: onRead, title: t('Mark as read'), 'aria-label': t('Mark as read') }, h(CheckIcon)) : null,
        h('button', { type: 'button', className: 'bt-ib-link', onClick: onOpen }, t('Open in chat')))))
}

/**
 * The inbox page over the conversation column. Waiting for you: a single-column batch
 * triage list where every item is directly actionable with one click and zero nested
 * boxes. New replies: unread conversations; clicking opens the chat.
 */
export function InboxPane({ paneLeft, modal, roster, actions, useSessions, useWork, useComputer, useSessionStatus, useBotCompletions, useBrowserHolds, useBrowserTabs, useBrowserPages, embedded = false, expanded = false, onToggleExpanded, overlay = false, leaving = false }) {
  const [tab, setTab] = useState('wait')
  const [who, setWho] = useState('all')
  const [query, setQuery] = useState('')
  const [state, setState] = useState('all')
  const [selected, setSelected] = useState(null)
  const [readBusy, setReadBusy] = useState(false)
  const [readError, setReadError] = useState('')
  const readFlight = useRef(false)
  const selectionRows = useRef([])
  const [focused, setFocused] = useState(false)
  const paneRef = useRef(null)
  const refs = useRef(new Map())

  useEffect(() => {
    const opener = typeof document !== 'undefined' ? document.activeElement : null
    paneRef.current?.focus?.({ preventScroll: true })
    return () => {
      if (typeof document === 'undefined' || !opener || typeof opener.focus !== 'function' || opener.isConnected === false) return
      const active = document.activeElement
      if (!active || active === document.body || paneRef.current?.contains?.(active)) {
        opener.focus({ preventScroll: true })
      }
    }
  }, [])

  const items = inboxItems(roster)
  const gone = useLeaving(items)
  const approvals = (useWork ?? useNothing)(work => work?.approvals) ?? NONE
  const paused = (useWork ?? useNothing)(work => work?.paused) ?? NONE
  const agentDelegations = (useWork ?? useNothing)(work => work?.agentDelegations) ?? NONE
  const asks = (useComputer ?? useNothing)(computer => computer?.asks) ?? {}
  const computerHolds = (useComputer ?? useNothing)(computer => computer?.holds) ?? {}
  const browserHolds = (useBrowserHolds ?? useNothing)(holds => holds) ?? {}
  const hooks = { approvals, paused, agentDelegations, asks, computerHolds, browserHolds, browser: { useBrowserTabs, useBrowserPages } }

  const visible = [...items, ...gone.values()]
    .filter((item, index, all) => all.findIndex(other => other.id === item.id) === index)
  const list = (useSessions ?? useNothing)(value => value) ?? { byId: {} }
  const statuses = (useSessionStatus ?? useNothing)(value => value)
  const completions = (useBotCompletions ?? useNothing)(value => value)
  const conversations = inboxConversations({ roster, list, statuses, completions })
  const history = inboxHistory(roster)
  const sourceRows = [...visible, ...conversations, ...history]
  const sources = [...new Set(sourceRows.map(inboxSourceKey).filter(Boolean))]
  const nameOf = id => {
    const row = sourceRows.find(source => inboxSourceKey(source) === id)
    const agent = row?.agentId ? agentSessionOwner(roster, row.sessionId, row.agentId) : undefined
    if (agent) {
      const session = list.byId?.[row.sessionId]
      const title = session?.displayTitle || session?.title || t('Agent session {number}', { number: agent.sessions.indexOf(row.sessionId) + 1 })
      return `${agent.name || t('MoMo agent')} · ${title}`
    }
    return roster.byId?.[id]?.name ?? roster.roomsById?.[id]?.name ?? row?.name ?? ''
  }
  useEffect(() => { if (who !== 'all' && !sources.includes(who)) setWho('all') }, [sources.join('|')])
  useEscape(() => selected ? setSelected(null) : actions.closeInbox?.(), !leaving && (!embedded || overlay || focused), { priority: embedded ? ESCAPE_PRIORITY.PANEL : ESCAPE_PRIORITY.DIALOG })
  const keepOpen = embedded && !overlay
  const filters = { query, source: who, roster }
  const shown = filterInbox(visible, filters)
  const replies = filterInbox(conversations.filter(row => row.unread), filters).sort((a, b) => b.at - a.at)
  const overview = inboxOverview(filterInbox(conversations, { ...filters, state }))
  const records = filterInbox(history, filters)
  const currentRows = tab === 'wait' ? shown : tab === 'replies' ? replies : tab === 'overview' ? overview.flatMap(([, rows]) => rows) : records
  const keyOf = row => row.key ?? row.id
  const selectedRow = selected ? [...conversations, ...items, ...history].find(row => keyOf(row) === keyOf(selected))
    ?? (selected.kind && !selected.resolvedAt ? history.find(row => row.id === selected.id) : null) ?? selected : null
  const detailRow = selectedRow ? {
    ...selectedRow,
    bot: selectedRow.bot ?? roster.byId?.[selectedRow.botId],
    room: selectedRow.room ?? roster.roomsById?.[selectedRow.roomId],
    agent: selectedRow.agent ?? (selectedRow.agentId ? agentSessionOwner(roster, selectedRow.sessionId, selectedRow.agentId) : undefined),
    title: selectedRow.conversation?.isMain && selectedRow.title === 'Main' ? t('Main conversation')
      : selectedRow.title === 'New conversation' ? t('New conversation') : selectedRow.title || nameOf(inboxSourceKey(selectedRow)),
  } : null
  const selectedConversation = selectedRow && conversations.find(row => row.sessionId === selectedRow.sessionId || (selectedRow.roomId && row.roomId === selectedRow.roomId))
  if (detailRow && selectedConversation) {
    detailRow.turn = selectedConversation.turn
    detailRow.unread = selectedConversation.unread
  }
  const read = async rows => {
    if (readFlight.current || !rows.length || !actions.inboxMarkRead) return
    readFlight.current = true
    setReadBusy(true)
    setReadError('')
    try { await actions.inboxMarkRead(rows) }
    catch (error) { setReadError(error?.message ?? String(error)) }
    finally { readFlight.current = false; setReadBusy(false) }
  }
  const openSource = (row, message) => {
    const sessionId = message?.sessionId ?? row.sessionId ?? row.roomId ?? row.botId
    if (message && sessionId) actions.openInboxMessage?.(row, message)
    else if (row.kind && !row.resolvedAt) { openItem(row, actions, keepOpen); return }
    else actions.openSession(sessionId)
    if (!keepOpen) actions.closeInbox?.()
  }
  const move = step => {
    const at = selectionRows.current.findIndex(row => keyOf(row) === keyOf(selected))
    const next = selectionRows.current[at + step]
    if (next) setSelected(next)
  }
  const selectRow = row => { selectionRows.current = currentRows; setSelected(row) }
  const changeTab = next => { setTab(next); setSelected(null); setReadError('') }
  const sections = INBOX_SECTIONS.map(([group, title]) => {
    const rows = shown.filter(item => item.group === group).sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))
    return { group, title, rows }
  }).filter(section => section.rows.length > 0)

  // ↑ ↓ step focus across cards or replies without stealing keys handled by inner
  // widgets (charts, menus, sliders, radiogroups, form inputs).
  const onKey = (event) => {
    if (selected) return
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key]
    if (step === undefined || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
    if (typeof Element !== 'undefined' && event.target instanceof Element
      && event.target.closest('input,textarea,select,[contenteditable=true],[role=menu],[role=listbox],[role=slider],[role=radiogroup]')) return
    const ids = tab === 'wait'
      ? sections.flatMap(section => section.rows).filter(item => !gone.has(item.id)).map(item => item.id)
      : currentRows.map(entry => `reply:${keyOf(entry)}`)
    if (ids.length === 0) return
    event.preventDefault()
    const active = typeof document !== 'undefined' ? document.activeElement : null
    const at = ids.findIndex((id) => {
      const node = refs.current.get(id)
      return node === active || Boolean(active && node?.contains?.(active))
    })
    const next = ids[at === -1 ? 0 : Math.max(0, Math.min(ids.length - 1, at + step))]
    const target = refs.current.get(next)
    target?.focus?.({ preventScroll: false })
    target?.scrollIntoView?.({ block: 'nearest' })
  }

  const count = items.length

  const segments = h(Segmented, { label: t('Inbox'), value: tab, className: 'bt-ib-seg' },
    [['wait', 'Waiting for you', count], ['replies', 'New replies', conversations.filter(row => row.unread).length],
      ['overview', 'Overview', 0], ['history', 'History', 0]].map(([id, label, count]) =>
      h('button', { key: id, type: 'button', 'aria-pressed': tab === id, onClick: () => changeTab(id) },
        t(label), count > 0 ? h('span', { className: 'bt-ib-tab-n' }, String(count)) : null)))
  const selectedIndex = selected ? selectionRows.current.findIndex(row => keyOf(row) === keyOf(selected)) : -1
  const renderRows = rows => h('div', { className: 'bt-ib-replies' }, rows.map(entry => h(ConversationRow, {
    key: keyOf(entry), entry, roster, onDetail: () => selectRow(entry), onOpen: () => openSource(entry),
    onRead: roster.readOnly || readBusy ? undefined : () => { void read([entry]) },
    itemRef: node => { const key = `reply:${keyOf(entry)}`; if (node) refs.current.set(key, node); else refs.current.delete(key) },
  })))

  return h(embedded ? Fragment : 'div', embedded ? null : { className: 'bt-pane bt-ib-pane', style: { left: paneLeft } },
    h(OptionKeyGuard),
    h('div', { ref: paneRef, tabIndex: -1, className: 'bt-ib-page', role: embedded ? 'region' : 'dialog', 'aria-modal': !embedded && modal || undefined, 'aria-label': t('Inbox'), onKeyDown: onKey,
      onFocusCapture: () => setFocused(true),
      onBlurCapture: event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false) },
    },
      h('header', { className: 'bt-ib-top', 'data-window-drag': true },
        h('div', { className: 'bt-ib-top-in' },
          h('div', { className: 'bt-ib-head-row' },
            h('div', { className: 'bt-ib-head-left' },
              h('h1', { className: 'bt-ib-title' }, embedded ? h(InboxIcon) : null, t('Inbox')),
              embedded ? null : segments),
            h('div', { className: 'bt-ib-head-actions' },
              embedded && onToggleExpanded && !overlay ? h('button', {
                type: 'button', className: 'bt-icon-btn', 'aria-label': t(expanded ? 'Minimize' : 'Expand'), title: t(expanded ? 'Minimize' : 'Expand'),
                'aria-pressed': expanded, onClick: onToggleExpanded,
              }, h('svg', { width: 16, height: 16, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
                h('path', { d: expanded ? 'M12 3v5h5M3 12h5v5M12 8l5-5M8 12l-5 5' : 'M12 3h5v5M3 12v5h5M17 3l-5 5M3 17l5-5' }))) : null,
              h('button', { type: 'button', className: 'bt-icon-btn bt-ib-close', 'aria-label': t('Close'), title: t('Close'), onClick: () => actions.closeInbox?.() }, h(CloseIcon)))),
          embedded ? segments : null,
          !selected ? h('div', { className: 'bt-ib-filters' },
            h('input', { type: 'search', value: query, 'aria-label': t('Search inbox'), placeholder: t('Search inbox'), onChange: event => setQuery(event.target.value) }),
            sources.length > 1 ? h('select', { value: who, 'aria-label': t(sourceRows.some(row => row.agentId) ? 'Filter by conversation' : 'Filter by Bot or group chat'), onChange: event => setWho(event.target.value) },
              h('option', { value: 'all' }, t('All sources')), sources.map(id => h('option', { key: id, value: id }, nameOf(id)))) : null,
            tab === 'overview' ? h('select', { value: state, 'aria-label': t('Conversation status'), onChange: event => setState(event.target.value) },
              h('option', { value: 'all' }, t('All statuses')), Object.entries(STATE_TEXT).map(([id, label]) => h('option', { key: id, value: id }, t(label)))) : null) : null,
          !selected && tab === 'replies' && replies.length > 0 ? h('div', { className: 'bt-ib-batch' },
            h('button', { type: 'button', className: 'bt-ib-link', disabled: readBusy || Boolean(roster.readOnly), onClick: () => { void read(replies) } }, t('Mark shown as read')),
            h('span', { className: 'bt-ib-time' }, t('Questions and approvals stay pending.'))) : null,
          readError ? h('p', { className: 'bt-danger bt-ib-error', role: 'alert' }, readError) : null)),
      h('style', null, INBOX_DETAIL_CSS),
      h('div', { className: 'bt-ib-scroll' },
        detailRow ? h(InboxDetail, {
          row: detailRow, roster, actions, onBack: () => setSelected(null), onOpen: openSource,
          onRead: selectedConversation ? () => actions.inboxMarkRead?.([selectedConversation]) : undefined,
          onUnread: selectedConversation ? () => actions.inboxMarkUnread?.(selectedConversation) : undefined,
          onPrevious: selectedIndex > 0 ? () => move(-1) : undefined,
          onNext: selectedIndex >= 0 && selectedIndex < selectionRows.current.length - 1 ? () => move(1) : undefined,
          renderAction: item => items.some(current => current.id === item.id)
            ? h(ItemBody, { item, bot: roster.byId?.[item.botId], summary: inboxSummary(item, t), roster, actions, hooks, keepOpen })
            : item.kind ? h('p', { className: 'bt-note' }, t('No longer waiting')) : null,
        }) : tab === 'wait'
          ? (shown.length === 0
              ? h(Empty, { text: t(query || who !== 'all' ? 'No inbox items match your filters.' : 'Nothing waits for you') })
              : sections.map(({ group, title, rows }) => {
                  const left = rows.filter(item => !gone.has(item.id)).length
                  return h('section', { key: group, className: 'bt-ib-sec' },
                    h('h3', null,
                      h('span', { className: 'bt-ib-dot', 'data-group': group, 'aria-hidden': true }), t(title),
                      left > 0 ? h('span', { className: 'bt-ib-sec-n' }, String(left)) : null),
                    h('div', { className: 'bt-ib-list' }, rows.map(item => h(TriageCard, {
                      key: item.id, item, gone: gone.has(item.id), roster, actions, hooks, keepOpen,
                      onDetail: () => selectRow(item),
                      itemRef: node => { if (node) refs.current.set(item.id, node); else refs.current.delete(item.id) },
                    }))))
                }))
          : tab === 'overview'
            ? overview.length ? overview.map(([title, rows]) => h('section', { key: title, className: 'bt-ib-sec' }, h('h3', null, t(title)), renderRows(rows)))
              : h(Empty, { text: t('No inbox items match your filters.') })
            : tab === 'history'
              ? h(Fragment, null,
                  h('p', { className: 'bt-note bt-ib-history-note' }, t('Items that stopped waiting in the last 30 days. History starts with this update.')),
                  records.length ? renderRows(records) : h(Empty, { text: t('No history yet') }))
              : replies.length ? renderRows(replies) : h(Empty, { text: t(query || who !== 'all' ? 'No inbox items match your filters.' : 'No new replies') }))))
}

export const INBOX_CSS = `
.bt-ib-trigger{position:relative}
.bt-ib-trigger[data-has]{color:var(--bt-ink)}
.bt-ib-trigger[aria-current=page]{background:var(--bt-active);color:var(--bt-ink)}
.bt-row.bt-ib-nav{flex:none;min-height:36px;padding:6px 10px;font-size:14px;line-height:20px}
.bt-ib-nav>svg{flex:none;color:var(--bt-ink-2)}
.bt-ib-badge{position:absolute;top:-1px;right:-2px;min-width:15px;height:15px;padding:0 4px;box-sizing:border-box;border-radius:999px;corner-shape:round;background:var(--bt-accent);color:var(--bt-accent-ink);font-size:10px;line-height:15px;font-weight:600;text-align:center;font-variant-numeric:tabular-nums;box-shadow:0 0 0 1.5px var(--bt-sidebar);pointer-events:none}
.bt-ib-nav>.bt-ib-badge{position:static;flex:none;margin-inline-start:auto;box-shadow:none}
.bt-ib-trigger[data-rail] .bt-ib-badge{top:-3px;right:-3px;min-width:16px;height:16px;line-height:16px}
.bt-ib-pane{z-index:44}
.bt-ib-page{flex:1;min-width:0;display:flex;flex-direction:column;background:var(--bt-main);color:var(--bt-ink);font-family:var(--bt-font)}
.bt-ib-page:focus{outline:none}
.bt-ib-top{flex:none;padding:14px 28px 12px;border-bottom:1px solid var(--bt-line);box-sizing:border-box}
.bt-ib-top-in{display:flex;flex-direction:column;gap:10px;max-width:680px;margin:0 auto}
.bt-ib-head-row{display:flex;align-items:center;justify-content:space-between;gap:12px}
.bt-ib-head-actions{display:flex;align-items:center;gap:4px;flex:none}
.bt-ib-title{display:inline-flex;align-items:center;gap:8px}
.bt-ib-head-left{display:flex;align-items:center;gap:16px;min-width:0;flex-wrap:wrap}
.bt-ib-top h1{margin:0;font-size:18px;line-height:24px;font-weight:600;letter-spacing:-.015em;white-space:nowrap}
.bt-ib-close{flex:none;color:var(--bt-ink-2)}
.bt-ib-seg{flex:none}
.bt-ib-seg button{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 12px;font-size:13px;white-space:nowrap}
.bt-ib-tab-n{font-size:11px;line-height:16px;font-weight:600;color:var(--bt-ink-3);font-variant-numeric:tabular-nums}
.bt-ib-seg button[aria-pressed=true] .bt-ib-tab-n{color:var(--bt-ink-2)}
.bt-ib-pills{display:flex;align-items:center;gap:4px;flex-wrap:wrap;min-width:0}
.bt-ib-pill{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 9px;border:0;border-radius:999px;background:transparent;color:var(--bt-ink-2);font:inherit;font-size:12px;line-height:16px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color .12s ease,color .12s ease}
.bt-ib-pill:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-ib-pill[aria-pressed=true]{background:var(--bt-active);color:var(--bt-ink)}
.bt-ib-pill:focus-visible,.bt-ib-row:focus-visible,.bt-ib-link:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-ib-scroll{flex:1;min-height:0;overflow-y:auto;padding:20px 28px 40px;display:flex;flex-direction:column;gap:24px;box-sizing:border-box}
.bt-ib-scroll>*{width:100%;max-width:680px;margin:0 auto;box-sizing:border-box}
.bt-ib-sec{display:flex;flex-direction:column;gap:10px}
.bt-ib-sec h3{display:flex;align-items:center;gap:7px;margin:0;padding:0 2px;font-size:12px;line-height:16px;font-weight:600;color:var(--bt-ink-2)}
.bt-ib-dot{width:6px;height:6px;border-radius:50%;corner-shape:round;flex:none;background:var(--bt-ink-3)}
.bt-ib-dot[data-group=decide]{background:var(--bt-star)}
.bt-ib-dot[data-group=fix]{background:var(--bt-danger)}
.bt-ib-dot[data-group=suggest]{background:var(--bt-accent)}
.bt-ib-sec-n{color:var(--bt-ink-3);font-weight:500;font-variant-numeric:tabular-nums}
.bt-ib-list{display:flex;flex-direction:column;gap:10px}
.bt-ib-row{border-radius:12px;background:var(--bt-card);border:1px solid var(--bt-line);box-sizing:border-box;transition:border-color .12s ease,opacity .16s ease}
.bt-ib-row:hover:not([data-gone]){border-color:var(--bt-line-2)}
.bt-ib-row[data-gone]{opacity:.52}
.bt-ib-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:38px;padding:7px 12px 7px 14px;border-bottom:1px solid var(--bt-line);box-sizing:border-box}
.bt-ib-who{display:flex;align-items:center;gap:6px;min-width:0;font-size:12px;line-height:16px;color:var(--bt-ink-2)}
.bt-ib-noface{flex:none}
.bt-ib-name{min-width:0;font-size:13px;line-height:18px;font-weight:500;color:var(--bt-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-ib-sep{flex:none;color:var(--bt-ink-3)}
.bt-ib-kind{flex:none;font-weight:500;color:var(--bt-ink-2)}
.bt-ib-kind[data-group=decide]{color:var(--bt-warn)}
.bt-ib-kind[data-group=fix]{color:var(--bt-danger)}
.bt-ib-kind[data-group=suggest]{color:var(--bt-accent)}
.bt-ib-time{flex:none;font-size:11px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums;white-space:nowrap}
.bt-ib-ok{flex:none;display:inline-flex;align-items:center;gap:4px;font-size:12px;line-height:16px;color:var(--bt-green);font-weight:500;white-space:nowrap}
.bt-ib-ok svg{width:14px;height:14px}
.bt-ib-link{flex:none;display:inline-flex;align-items:center;gap:2px;height:24px;padding:0 6px;border:0;border-radius:6px;background:transparent;color:var(--bt-ink-2);font:inherit;font-size:12px;line-height:16px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color .12s ease,color .12s ease}
.bt-ib-link:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-ib-detail{padding:14px 16px}
.bt-ib-page .bt-ib-detail .bt-q-inline,.bt-ib-page .bt-ib-detail .bt-q-inline:has(>.dv-view-bare){margin:0;max-width:none;width:100%;order:0}
.bt-ib-page .bt-ib-detail .bt-q,.bt-ib-page .bt-ib-detail .bt-q-inline .bt-q,.bt-ib-page .bt-ib-detail .bt-mw-card,.bt-ib-page .bt-ib-detail .bt-q-inline .dv-view,.bt-ib-page .bt-ib-detail .bt-q-inline .dv-q,.bt-ib-page .bt-ib-detail .dv-view,.bt-ib-page .bt-ib-detail .dv-q{margin:0;max-width:none;width:100%;order:0;padding:0;border:0;border-radius:0;background:none;box-shadow:none;animation:none}
.bt-ib-page .bt-ib-detail .bt-q-submit,.bt-ib-page .bt-ib-detail .dv-q-submit{animation:none}
.bt-ib-compact{display:flex;align-items:center;justify-content:space-between;gap:12px}
.bt-ib-compact-text{min-width:0;font-size:14px;line-height:20px;font-weight:500;color:var(--bt-ink)}
.bt-ib-btn{flex:none;height:30px;padding:0 14px;font-size:13px;font-weight:500}
.bt-ib-gone-summary{padding:10px 16px 12px;font-size:13px;line-height:18px;color:var(--bt-ink-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-ib-replies{display:flex;flex-direction:column;gap:4px}
.bt-ib-reply-row{width:100%;display:flex;align-items:center;gap:12px;padding:12px 14px;border-radius:10px;background:transparent;border:0;color:inherit;font:inherit;text-align:left;cursor:pointer;transition:background-color .12s ease}
.bt-ib-reply-row:hover{background:var(--bt-hover)}
.bt-ib-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
.bt-ib-reply-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;min-width:0}
.bt-ib-reply-top{display:inline-flex;align-items:center;gap:7px;min-width:0;font-size:14px;line-height:20px;font-weight:500;color:var(--bt-ink)}
.bt-ib-unread-dot{width:6px;height:6px;border-radius:50%;corner-shape:round;flex:none;background:var(--bt-accent)}
.bt-ib-preview{font-size:13px;line-height:18px;color:var(--bt-ink-2);overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.bt-ib-go{flex:none;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;color:var(--bt-ink-3);transition:color .12s ease}
.bt-ib-reply-row:hover .bt-ib-go{color:var(--bt-ink-2)}
.bt-ib-empty{display:flex;flex-direction:column;align-items:center;gap:12px;margin-top:108px!important;text-align:center}
.bt-ib-empty-mark{width:48px;height:48px;border-radius:50%;corner-shape:round;display:inline-flex;align-items:center;justify-content:center;background:var(--bt-hover);color:var(--bt-ink-3)}
.bt-ib-empty-text{font-size:14px;line-height:20px;font-weight:500;color:var(--bt-ink-2)}
.bt-ib-seg{max-width:100%;overflow-x:auto;scrollbar-width:thin;box-sizing:border-box}
.bt-ib-seg button{flex:none;padding:0 8px;font-size:12px}
.bt-ib-filters{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.bt-ib-filters input,.bt-ib-filters select{min-width:0;min-height:32px;box-sizing:border-box;border:1px solid var(--bt-line);border-radius:8px;background:var(--bt-card);color:var(--bt-ink);padding:4px 8px;font:inherit;font-size:12px;line-height:16px}
.bt-ib-filters input{flex:1 1 160px}
.bt-ib-filters select{flex:1 1 120px;max-width:100%}
.bt-ib-filters input:focus-visible,.bt-ib-filters select:focus-visible,.bt-ib-reply-row:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-ib-batch{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.bt-ib-batch .bt-ib-time{white-space:normal}
.bt-ib-error,.bt-ib-history-note{margin:0;font-size:12px;line-height:18px;overflow-wrap:anywhere}
.bt-ib-conversation{overflow:hidden}
.bt-ib-row-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 8px 6px 14px}
.bt-ib-page .bt-ib-name{overflow-wrap:anywhere}
.bt-ib-link:disabled{opacity:.5;cursor:default}
@media (prefers-reduced-motion:reduce){.bt-ib-pill,.bt-ib-row,.bt-ib-reply-row,.bt-ib-link,.bt-ib-go{transition:none}}
`
