import { createElement as h, useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { StatusAlert } from '../../../ds-bot/src/client/ui/controls.js'
import { summaryText } from './agent-summary-copy.js'
import { agentSubagentAddress, agentSubagentPath, agentSubagentTitle, groupAgentSubagents, SubagentAvatar, useAgentSubagents } from './agent-subagents-model.js'
import { ClassicTrajectory } from './classic-trajectory.js'
import { buildTrajectoryRows } from './classic-trajectory-model.js'
import { SessionTranscript, useSessionFollow } from './session-chat.js'

export { groupAgentSubagents, SubagentAvatar, useAgentSubagents } from './agent-subagents-model.js'

const EMPTY_HOOKS = {}
const EMPTY_ROSTER = {}
const EMPTY_ACTIONS = {}
const useNoRoster = select => select(EMPTY_ROSTER)
const FINISHED_INITIAL = 10
const FINISHED_PAGE = 50

function SubagentStatus({ row }) {
  if (row.status === 'inactive' && row.transcriptAvailable && !row.external && !row.reason) return null
  const status = row.external ? 'External' : row.reason || !row.transcriptAvailable ? 'Unavailable'
    : row.status === 'running' ? 'Running' : row.status === 'inactive' ? 'Inactive' : 'Unknown'
  return h('span', { className: 'dsb-subagents-status', 'data-running': status === 'Running' ? '' : undefined }, summaryText(status))
}

function BackToSubagents({ backRef, goBack }) {
  return h('button', {
    ref: backRef, type: 'button', className: 'bt-soft bt-soft-sm dsb-subagents-back', onClick: goBack,
    'aria-label': summaryText('Back to subagents'),
  }, h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.55, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: 'M16 10H4.5m4.25-4.25L4.5 10l4.25 4.25' })),
  summaryText('Back to list'))
}

function SubagentGroup({ label, rows, count = rows.length, empty, byId, rootId, select, lastId, children }) {
  return h('section', { className: 'dsb-subagents-group', 'aria-label': summaryText(label) },
    h('h3', null, summaryText(label), h('span', { className: 'dsb-subagents-count' },
      h('span', { 'aria-hidden': true }, ' · '), count.toLocaleString())),
    rows.length ? h('ul', null, rows.map(row => {
      const path = agentSubagentPath(byId, rootId, row.id)
      const origin = row.status === 'running' && path.length > 1 ? byId.get(row.parentId) : null
      const assignedBy = origin ? agentSubagentTitle(origin) : null
      const title = agentSubagentTitle(row)
      const content = [
        h(SubagentAvatar, { key: 'avatar', row }),
        h('span', { className: 'dsb-subagents-name', key: 'name' },
          h('strong', { title }, title),
          assignedBy ? h('span', { title: assignedBy }, summaryText('Assigned by {name}', { name: assignedBy })) : null),
        h(SubagentStatus, { row, key: 'status' }),
      ]
      return h('li', { key: row.id },
        path.length ? h('button', {
          type: 'button', className: 'dsb-subagents-row', 'data-subagent-id': row.id,
          'data-current': row.id === lastId ? '' : undefined,
          onClick: event => select(row.id, event.currentTarget),
        }, content) : h('div', { className: 'dsb-subagents-row', 'data-unavailable': '' }, content))
    })) : h('p', { className: 'dsb-subagents-note' }, summaryText(empty)),
    children)
}

function useChildTranscriptScroll(view, keep) {
  const viewport = useRef(null)
  const following = useRef(true)
  const sync = useCallback(() => {
    const node = viewport.current
    if (!node) return
    if (keep.current !== null) {
      node.scrollTop = node.scrollHeight - keep.current
      keep.current = null
    } else if (following.current) {
      node.scrollTop = node.scrollHeight
    }
  }, [keep])
  useLayoutEffect(sync, [sync, view?.log])
  return { viewport, sync, onScroll(event) {
    const node = event.currentTarget
    following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24
  } }
}

function SubagentDetail({ address, row, team, visible, registry, readOnly, backRef, goBack, onOpenSubagent, onContinue }) {
  const { sessionId, parentSessionId: parent, mode, ancestors } = address
  const hooks = team?.hooks ?? EMPTY_HOOKS
  const useRoster = hooks.useRoster ?? team?.useRoster ?? useNoRoster
  const roster = useRoster(value => value)
  const feed = team?.chat
  const keep = useRef(null)
  const view = useSessionFollow({ sessionId, parent, mode, enabled: visible, feed, readOnly, keep })
  const trajectory = useMemo(() => buildTrajectoryRows(view.log.events), [view.log.events])
  const scroll = useChildTranscriptScroll(view, keep)
  const id = useId()
  const failure = view.terminalError ? 'Session unavailable' : view.failed ? 'Couldn’t load this conversation' : null
  const loadEarlier = () => {
    if (scroll.viewport.current) {
      void view.loadEarlier(scroll.viewport.current)
    }
  }
  return h('article', { className: 'dsb-subagents-detail', 'aria-labelledby': id },
    h(BackToSubagents, { backRef, goBack }),
    h('header', { className: 'dsb-subagents-detail-header' },
      h('div', { className: 'dsb-subagents-detail-head' },
        h(SubagentAvatar, { row }),
        h('h3', { id }, agentSubagentTitle(row))),
      h(SubagentStatus, { row }),
      !failure && onContinue
        ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm dsb-subagents-continue', onClick: onContinue }, summaryText('Continue conversation'))
        : null),
    h('section', { className: 'dsb-subagents-conversation', 'aria-label': summaryText('Conversation') },
      failure ? h(StatusAlert, { error: summaryText(failure) }) : null,
      failure ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: view.retry }, summaryText('Retry')) : null,
      view.loading ? h('p', { className: 'dsb-subagents-note', role: 'status' }, summaryText('Loading…')) : null,
      !view.loading && !failure && !view.log.events.length && !view.log.writing
        ? h('p', { className: 'dsb-subagents-note' }, summaryText('No messages yet')) : null,
      view.hasMore || view.pageFailed ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: view.paging, onClick: loadEarlier },
        summaryText(view.paging ? 'Loading…' : view.pageFailed ? 'Couldn’t load earlier messages · Retry' : 'Load earlier')) : null,
      h('div', { className: 'dsb-subagents-transcript', ref: scroll.viewport, onScroll: scroll.onScroll },
        h('div', { className: 'dsb-flow', role: 'feed', 'aria-label': agentSubagentTitle(row), 'aria-busy': view.loading },
          h(SessionTranscript, {
            log: view.log, sessionId, parent, mode, ancestors, roster, actions: EMPTY_ACTIONS, feed, registry,
            classic: true, readOnly: true, running: row.status === 'running',
            onOpenSubagent, useUi: hooks.useUi,
            thinkingAt: view.thinkingAt, hasMore: view.hasMore, quietSeq: view.quietSeq, reloadEpoch: view.reloadEpoch,
            onTailHydrated: scroll.sync,
          })))),
    h('section', { className: 'dsb-subagents-trajectory', 'aria-label': summaryText('Trajectory') },
      h('h4', null, summaryText('Trajectory')),
      h(ClassicTrajectory, { rows: trajectory, state: view })))
}

function SessionSubagentView({ sessionId, data, team, visible, registry, readOnly, catalog }) {
  const supplied = catalog?.sessionId === sessionId ? catalog : null
  const local = useAgentSubagents({ sessionId, data, team, enabled: visible && !supplied })
  const { rows, loading, error, refresh } = supplied ?? local
  const [selected, setSelected] = useState(null)
  const [lastId, setLastId] = useState(null)
  const [finishedLimit, setFinishedLimit] = useState(FINISHED_INITIAL)
  const back = useRef(null), list = useRef(null), returnFocus = useRef(null)
  const shouldFocusDetail = useRef(false)
  const shouldRestoreFocus = useRef(false)
  const groups = useMemo(() => groupAgentSubagents(rows), [rows])
  const byId = useMemo(() => new Map(rows.map(row => [row.id, row])), [rows])
  const address = useMemo(() => agentSubagentAddress(byId, sessionId, selected), [byId, sessionId, selected])
  const row = byId.get(selected)
  const more = Math.max(0, Math.min(FINISHED_PAGE, groups.finished.length - finishedLimit))
  const groupProps = { byId, rootId: sessionId, select, lastId }
  const allowContinue = !readOnly && address?.mode === 'continuable'
    && typeof team?.actions?.openAgentSubagentConversation === 'function'

  function select(id, from) {
    if (!agentSubagentPath(byId, sessionId, id).length) return
    if (from) returnFocus.current = from
    shouldFocusDetail.current = id !== selected
    setSelected(id)
    setLastId(id)
  }
  function goBack() {
    shouldRestoreFocus.current = true
    setSelected(null)
  }
  useLayoutEffect(() => {
    if (!visible) return
    if (selected && shouldFocusDetail.current) {
      shouldFocusDetail.current = false
      back.current?.focus({ preventScroll: true })
    } else if (!selected && shouldRestoreFocus.current) {
      shouldRestoreFocus.current = false
      const node = list.current?.contains(returnFocus.current) ? returnFocus.current : list.current
      node?.focus({ preventScroll: true })
    }
  }, [selected, visible])

  return h('div', { className: 'dsb-subagents-pane', 'data-agent-subagents': '' },
    h('div', { ref: list, className: 'dsb-subagents-list', hidden: Boolean(selected), tabIndex: -1, 'aria-label': summaryText('Session subagents'), role: 'region' },
      loading && !rows.length ? h('p', { className: 'dsb-subagents-note', role: 'status' }, summaryText('Loading…')) : null,
      error ? h('div', { className: 'dsb-subagents-error' },
        h(StatusAlert, { error: summaryText('Couldn’t load subagents') }),
        h('button', { className: 'bt-soft bt-soft-sm', type: 'button', onClick: refresh }, summaryText('Retry'))) : null,
      !loading && !error && !rows.length ? h('p', { className: 'dsb-subagents-note' }, summaryText('No subagents')) : null,
      rows.length ? h(SubagentGroup, { ...groupProps, label: 'Active', rows: groups.active, empty: 'No active subagents' }) : null,
      rows.length ? h(SubagentGroup, { ...groupProps, label: 'Ended', rows: groups.finished.slice(0, finishedLimit), count: groups.finished.length, empty: 'No finished subagents' },
        more ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm dsb-subagents-more', onClick: () => setFinishedLimit(limit => limit + more) }, summaryText('Show {count} more', { count: more })) : null) : null,
      groups.unavailable.length ? h(SubagentGroup, { ...groupProps, label: 'Unavailable', rows: groups.unavailable }) : null),
    selected && address && row ? h(SubagentDetail, {
      key: selected, address, row, team, visible, registry, readOnly, backRef: back, goBack,
      onOpenSubagent: entry => select(entry?.sessionId),
      onContinue: allowContinue
        ? () => team.actions.openAgentSubagentConversation(sessionId, agentSubagentPath(byId, sessionId, selected))
        : null,
    }) : selected ? h('section', { className: 'dsb-subagents-detail' },
      h(BackToSubagents, { backRef: back, goBack }),
      h(StatusAlert, { error: summaryText('Session unavailable') })) : null)
}

export function AgentSubagentsPane({ sessionId, visible = true, ...props }) {
  return sessionId ? h(SessionSubagentView, { key: sessionId, sessionId, visible, ...props }) : null
}
