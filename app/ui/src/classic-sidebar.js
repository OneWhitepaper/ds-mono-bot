// MoMo agent sidebar, session header, and blank-session hero for the desktop
// app's own interface (docs/plans/2026-11-21-own-frontend.md): a plain session list
// (create, rename, archive) sharing the exact same conversation view and workspace right panel.
import { createElement as h, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { MoMoMark } from '../../../ds-bot/src/client/brand.js'
import { FolderMenu } from '../../../ds-bot/src/client/folder-menu.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { CheckIcon, ChevronRightIcon, DotsIcon, FolderIcon, GlobeIcon, PencilIcon, PinIcon, PlusIcon, SearchIcon, SidebarIcon, SpinnerIcon } from '../../../ds-bot/src/client/icons.js'
import { SPRING_POP, useAutoHideScrollbar, useLinger } from '../../../ds-bot/src/client/motion.js'
import { visibleClassicSessions } from '../../../ds-bot/src/client/shortcuts-model.js'
import { clockLabel, relativeShort } from '../../../ds-bot/src/client/text.js'
import { Dialog } from '../../../ds-bot/src/client/ui/dialog.js'
import { MOMO_AGENT_NAME } from '../../../ds-bot/src/shared/brand.js'
import { summaryText } from './agent-summary-copy.js'
import { backgroundJobTitle, isActiveBackgroundJob, useClassicBackgroundJobs } from './background-job-list.js'
import { BackgroundJobPanel, JOB_STATUS_LABELS, JobStopButton, jobStatusTone } from './background-job-panel.js'
import { DeleteAgentSessionDialog } from './delete-agent-session-dialog.js'


const CLASSIC_BROWSER_OWNER = 'classic'

const heroMotion = { '--dsb-brand-motion-ms': `${SPRING_POP.duration}ms`, '--dsb-brand-motion-curve': SPRING_POP.easing }
const sessionLabel = session => (!session.blank && session.title && session.title.trim() !== '' ? session.title : t('New session'))
const legacyTeamWorkspaceNames = new Set(['DS Bot', 'DeepSeek Bot', 'MoMo bot'])

function folderBaseName(cwd) {
  if (typeof cwd !== 'string') return ''
  const trimmed = cwd.trim().replace(/[\\/]+$/, '')
  if (trimmed === '') return ''
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] || trimmed
}

function ClassicSessionRow({ session, agent, actions, renaming, menuOpen, showChatSelection, onDelete }) {
  const inputRef = useRef(null)
  const settledRef = useRef(false)
  useLayoutEffect(() => {
    if (!renaming) { settledRef.current = false; return }
    settledRef.current = false
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [renaming])

  if (renaming) {
    const initialTitle = session.blank ? '' : session.title
    const commit = (keep) => {
      if (settledRef.current) return
      settledRef.current = true
      const value = inputRef.current?.value ?? ''
      if (!keep || value.trim() === '' || value.trim() === initialTitle) {
        actions.endAgentRename?.()
        return
      }
      void (async () => {
        try {
          await actions.renameAgentSession(agent.id, session.id, value)
          actions.endAgentRename?.()
        } catch (error) {
          settledRef.current = false
          actions.reportError?.(error, 'agent-rename')
        }
      })()
    }
    return h('div', { className: 'dsb-classic-row dsb-classic-editing', role: 'listitem', 'data-session-id': session.id },
      h('input', {
        ref: inputRef,
        className: 'bt-input dsb-classic-input',
        defaultValue: initialTitle,
        placeholder: t('New session'),
        'aria-label': t('Rename'),
        onKeyDown: (event) => {
          if (event.nativeEvent?.isComposing) return
          if (event.key === 'Enter') commit(true)
          else if (event.key === 'Escape') {
            event.stopPropagation()
            commit(false)
          }
        },
        onBlur: () => commit(true),
      }))
  }

  const selected = showChatSelection && session.active
  const canOpenMenu = Boolean(actions.openMenu)
  const openMenu = (event, { anchored = false, focusFirst = false } = {}) => {
    if (!canOpenMenu) return
    event.preventDefault?.()
    event.stopPropagation()
    const trigger = event.currentTarget
    const rect = anchored ? trigger?.getBoundingClientRect?.() : null
    actions.openMenu({ kind: 'agent-session', id: session.id, agentId: agent.id,
      x: rect ? rect.left : event.clientX, y: rect ? rect.bottom + 4 : event.clientY,
      origin: 'sidebar', trigger, focusFirst,
      onConfirmDelete: onDelete ? () => onDelete({ agentId: agent.id, sessionId: session.id, title: sessionLabel(session) }) : undefined })
  }
  return h('div', {
    className: 'dsb-classic-row',
    role: 'listitem',
    'data-active': selected ? '' : undefined,
    'data-has-actions': canOpenMenu ? '' : undefined,
    'data-menu-open': menuOpen ? '' : undefined,
    'data-session-id': session.id,
  },
  h('button', {
    type: 'button',
    className: 'dsb-classic-btn',
    'aria-current': selected ? 'page' : undefined,
    onClick: () => actions.openAgentSession(session.id),
    onContextMenu: event => openMenu(event, { anchored: !event.clientX && !event.clientY }),
    onKeyDown: (event) => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openMenu(event, { anchored: true, focusFirst: true })
    },
  },
  session.pinned ? h('span', { className: 'dsb-classic-pin', role: 'img', 'aria-label': t('Pinned'), title: t('Pinned') }, h(PinIcon)) : null,
  session.unread ? h('span', { className: 'dsb-classic-unread', role: 'img', 'aria-label': t('Unread activity'), title: t('Unread activity') }) : null,
  h('span', { className: 'dsb-classic-title' }, sessionLabel(session)),
  session.running
    ? h('span', { className: 'dsb-classic-spinner', role: 'status', 'aria-label': t('Working…'), title: t('Working…') }, h(SpinnerIcon))
    : session.at > 0 ? h('span', { className: 'dsb-classic-time' }, relativeShort(session.at)) : null),
  canOpenMenu ? h('button', {
      type: 'button',
      className: 'bt-icon-btn dsb-classic-acts',
      'aria-label': t('Session actions'),
      'aria-haspopup': 'menu',
      'aria-expanded': menuOpen,
      title: t('Session actions'),
      onClick: (event) => {
        if (menuOpen && actions.closeMenu) actions.closeMenu()
        else openMenu(event, { anchored: true, focusFirst: event.detail === 0 })
      },
      onKeyDown: (event) => {
        if (event.key === 'ArrowDown') openMenu(event, { anchored: true, focusFirst: true })
      },
    }, h(DotsIcon)) : null)
}

export function ClassicSidebar({ useRoster, useSessions, useSessionStatus, useUi, actions, wide, pluginRows, showChatSelection = true, allowInlineRename = true }) {
  const onListScroll = useAutoHideScrollbar()
  const roster = useRoster(value => value)
  const agent = (roster.agents ?? [])[0] ?? null
  const readOnly = Boolean(roster.readOnly)
  const [deleting, setDeleting] = useState(null)
  const canDelete = !readOnly && roster.agentSessionDeleteAvailable === true && typeof actions.deleteAgentSession === 'function'
  const renaming = useUi(value => value.renameAgent)
  const menuSession = useUi(value => value.menu?.origin === 'sidebar' ? value.menu.id : null)

  const sessionIds = agent?.sessions ?? []
  const infoKey = useSessions(list => JSON.stringify(visibleClassicSessions(roster, list.byId).map(({ id, updatedAt }) => {
    const row = list.byId[id]
    const blank = row?.blank === true
    return {
      id,
      blank,
      title: blank ? '' : (row?.displayTitle || row?.title || ''),
      at: updatedAt,
      pinned: row?.pinned === true,
      unread: row?.unread === true,
      running: row?.running === true,
      active: (row?.retainedBy?.mainView ?? 0) > 0,
      workspaceId: row?.workspaceId || '',
      workspaceName: row?.workspaceName || '',
    }
  })))

  const workspacesKey = useSessions(list => JSON.stringify(list.workspaces ?? []))
  const folded = useUi(value => value.agentWorkspaceFolds) ?? NO_UI_STATE
  const workspaceOrder = useRef([])
  const statusKey = useSessionStatus(map => JSON.stringify(sessionIds.map(id => ({
    id,
    running: map.get(agent?.conversationVersions?.[id]?.executionId ?? id)?.running,
  }))))

  const sessions = useMemo(() => {
    const statuses = Object.fromEntries(JSON.parse(statusKey).map(entry => [entry.id, entry]))
    return JSON.parse(infoKey).map(entry => ({
      ...entry,
      running: statuses[entry.id]?.running ?? entry.running,
    }))
  }, [infoKey, statusKey])

  const createSession = (options) => {
    if (readOnly) return
    const promise = agent
      ? actions.newAgentSession(agent.id, options)
      : actions.addAgent(options)
    void Promise.resolve(promise).catch(error => actions.reportError?.(error, 'agent-session'))
  }

  const workspaceName = (id, name) => id && id === roster.workspaceId && legacyTeamWorkspaceNames.has(name) ? t('MoMo default workspace') : name
  const workspaceList = JSON.parse(workspacesKey)
  const byWorkspace = new Map(workspaceList.map(ws => [ws.id, { ...ws, name: workspaceName(ws.id, ws.name), sessions: [] }]))
  for (const session of sessions) {
    const id = session.workspaceId || ''
    if (!byWorkspace.has(id)) byWorkspace.set(id, { id, name: workspaceName(id, session.workspaceName) || t(id ? 'Workspace' : 'Ungrouped'), sessions: [] })
    byWorkspace.get(id).sessions.push(session)
  }
  // Registry refreshes and late session metadata must not move projects already on screen.
  const ordered = new Map(workspaceOrder.current.filter(id => byWorkspace.has(id)).map(id => [id, byWorkspace.get(id)]))
  for (const [id, group] of byWorkspace) ordered.set(id, group)
  const groups = [...ordered.values()]
  useLayoutEffect(() => { workspaceOrder.current = groups.map(group => group.id) })

  if (!wide) {
    return h('div', { className: 'dsb-classic-rail', 'data-classic-sidebar': 'rail' },
      h('button', {
        type: 'button',
        className: 'bt-round dsb-classic-rail-btn',
        disabled: readOnly,
        'aria-label': t('New session'),
        title: t('New session'),
        onClick: () => createSession(),
      }, h(PencilIcon)))
  }

  return h('div', { className: 'dsb-classic-side', 'data-classic-sidebar': 'wide' },
    h('div', { className: 'dsb-classic-head' },
      h('span', { className: 'dsb-classic-brand' },
        h('span', { className: 'dsb-classic-brand-logo', 'aria-hidden': true }, h(MoMoMark, { size: 28 })),
        h('span', { className: 'dsb-classic-brand-name' }, MOMO_AGENT_NAME)),
      h('button', {
        type: 'button',
        className: 'bt-round dsb-classic-collapse',
        'aria-label': t('Collapse sidebar'),
        title: t('Collapse sidebar'),
        onClick: () => actions.toggleSidebar?.(),
      }, h(SidebarIcon))),
    readOnly ? h('div', { className: 'bt-hint bt-read-only dsb-classic-read-only', role: 'status' }, hostText(roster.readOnly)) : null,
    h('button', {
      type: 'button',
      className: 'dsb-classic-new',
      disabled: readOnly,
      onClick: () => createSession(),
    },
    h('span', { className: 'dsb-classic-new-ico', 'aria-hidden': true }, h(PencilIcon)),
    h('span', { className: 'dsb-classic-new-label' }, t('New session'))),
    agent && actions.openConversationSearch ? h('button', {
      type: 'button', className: 'dsb-agent-nav-row', 'aria-haspopup': 'dialog',
      onClick: () => actions.openConversationSearch({ agentId: agent.id, searchSessions: true }),
    }, h(SearchIcon), h('span', null, t('Search sessions'))) : null,
    !readOnly && actions.openAgentWorkspace ? h('button', {
        type: 'button', className: 'dsb-agent-nav-row dsb-classic-workspace-add', 'aria-haspopup': 'dialog',
        onClick: () => actions.openAgentWorkspace(result => {
          if (result?.id) actions.setAgentWorkspaceCollapsed(result.id, false)
        }),
      }, h(PlusIcon), h('span', null, t('Add project workspace'))) : null,
    pluginRows,
    h('div', { className: 'dsb-classic-list', onScroll: onListScroll },
      groups.length === 0 ? h('div', { className: 'dsb-classic-empty' },
        h('span', { className: 'dsb-classic-empty-text' }, t('No messages yet'))) : groups.map(group => h('div', { key: group.id },
          h('div', { className: 'dsb-classic-workspace' },
            h('button', { type: 'button', className: 'dsb-classic-workspace-title', 'aria-expanded': !folded[group.id],
              onClick: () => actions.setAgentWorkspaceCollapsed(group.id, !folded[group.id]),
            }, h(FolderIcon), h('span', null, group.name)),
            !readOnly && group.directories?.length && actions.editAgentWorkspace ? h('button', {
              type: 'button', className: 'bt-icon-btn dsb-classic-workspace-plus', 'aria-haspopup': 'dialog',
              'aria-label': t('Edit folders in {name}', { name: group.name }), title: t('Edit workspace folders'),
              onClick: () => actions.editAgentWorkspace(group),
            }, h(PencilIcon)) : null,
            group.id && !readOnly ? h('button', { type: 'button', className: 'bt-icon-btn dsb-classic-workspace-plus',
              'aria-label': t('New session in {name}', { name: group.name }), title: t('New session in {name}', { name: group.name }),
              onClick: () => {
                actions.setAgentWorkspaceCollapsed(group.id, false)
                createSession({ workspaceId: group.id })
              },
            }, h(PlusIcon)) : null),
          !folded[group.id] && group.sessions.length ? h('div', { role: 'list', 'aria-label': group.name },
            group.sessions.map(session => h(ClassicSessionRow, { key: session.id, session, agent, actions, renaming: allowInlineRename && renaming === session.id, menuOpen: menuSession === session.id, showChatSelection, onDelete: canDelete ? setDeleting : undefined }))) : null))),
    deleting ? h(DeleteAgentSessionDialog, {
      sessionTitle: deleting.title, readOnly: !canDelete, close: () => setDeleting(null),
      remove: () => actions.deleteAgentSession(deleting.agentId, deleting.sessionId),
    }) : null)
}

const NO_STATUS_MAP = new Map()
const NO_UI_STATE = {}
const NO_ROSTER_STATE = { browser: true }
const useNoStatus = selector => selector(NO_STATUS_MAP)
const useNoUi = selector => selector(NO_UI_STATE)
const useNoRoster = selector => selector(NO_ROSTER_STATE)

export function ClassicBackgroundJobs({ sessionId, feed, readOnly, state, initialJobId }) {
  const standalone = useClassicBackgroundJobs(sessionId, feed, !state)
  const [previewId, setPreviewId] = useState(initialJobId ?? null)
  useEffect(() => { setPreviewId(initialJobId ?? null) }, [sessionId, initialJobId])
  const { jobs, loading, error, refresh } = state ?? standalone

  if (loading) return h('p', { className: 'dsb-summary-meta', role: 'status' }, t('Loading…'))
  if (error) return h('div', { className: 'dsb-summary-meta', role: 'status' },
    summaryText('Couldn’t load background jobs'), ' ',
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: refresh }, t('Retry')))
  if (!jobs.length) return h('p', { className: 'dsb-summary-meta' }, summaryText('No background jobs'))

  const runningCount = jobs.filter(isActiveBackgroundJob).length
  return h('div', { className: 'dsb-summary-jobs' },
    runningCount > 0 ? h('div', { className: 'dsb-classic-pop-head' },
      h('span', { className: 'dsb-tool-pill', 'data-tone': 'warn' }, t('{count} running', { count: runningCount }))) : null,
    h('div', { className: 'dsb-classic-pop-list' }, jobs.map((item) => {
      const isOpen = previewId === item.id
      const title = backgroundJobTitle(item)
      return h('div', { key: item.id, className: 'dsb-classic-job-item' },
        h('div', { className: 'dsb-classic-job-head' },
          h('button', {
            type: 'button',
            className: 'dsb-classic-job-toggle',
            'aria-expanded': isOpen,
            onClick: () => setPreviewId(cur => (cur === item.id ? null : item.id)),
          },
          h('span', { className: 'dsb-classic-job-chev', 'data-open': isOpen ? '' : undefined, 'aria-hidden': true }, h(ChevronRightIcon)),
          h('span', { className: 'dsb-classic-pop-title', title }, title)),
          h('span', { className: 'dsb-tool-pill', 'data-tone': jobStatusTone(item.status) }, t(JOB_STATUS_LABELS[item.status] ?? item.status)),
          item.status === 'running' && !readOnly
            ? h(JobStopButton, { sessionId, jobId: item.id, onStopped: () => { void refresh() } })
            : null),
        isOpen ? h('div', { className: 'dsb-classic-job-body' },
          h(BackgroundJobPanel, { sessionId, jobId: item.id, feed, readOnly, initialStatus: item.status })) : null)
    })))
}

const EDIT_HISTORY_PAGE_SIZE = 8

function ConversationEditHistoryRow({ sessionId, agentId, version, seq, label, selected, leaving, buttonRef, onChoose, readConversation }) {
  const [prompt, setPrompt] = useState(null)
  useEffect(() => {
    if (typeof readConversation !== 'function' || !Number.isInteger(seq) || seq < 0) return
    let cancelled = false
    void Promise.resolve().then(() => readConversation({
      includeAgents: true, agentId, conversationId: sessionId, sessionId: version, seq,
    })).then(result => {
      if (cancelled) return
      const message = result?.messages?.find(item => item.seq === seq && item.who === 'user')
      if (message) setPrompt(message)
    }).catch(() => { /* Version selection remains available without a preview. */ })
    return () => { cancelled = true }
  }, [readConversation, agentId, sessionId, version, seq])

  const preview = prompt?.text?.trim().replace(/\s+/g, ' ').slice(0, 240)
  const date = prompt?.time > 0 ? new Date(prompt.time) : null
  return h('li', null, h('button', {
    ref: buttonRef,
    type: 'button',
    className: 'bt-soft dsb-agent-edit-history-row',
    'aria-current': selected ? 'true' : undefined,
    disabled: leaving,
    onClick: onChoose,
  }, h('span', { className: 'dsb-agent-edit-history-label' },
    preview ? h('span', { className: 'dsb-agent-edit-history-preview' }, preview) : null,
    h('span', { className: preview ? 'dsb-agent-edit-history-meta' : undefined },
      label,
      date && Number.isFinite(date.getTime()) ? h('time', { dateTime: date.toISOString() }, clockLabel(date.getTime())) : null)),
  selected ? h(CheckIcon) : h(ChevronRightIcon)))
}

function ConversationEditHistory({ sessionId, executionId, agentId, history, leaving, onClose, onOpenSession, readConversation }) {
  const [limit, setLimit] = useState(EDIT_HISTORY_PAGE_SIZE)
  const firstNewRow = useRef(null)
  useLayoutEffect(() => {
    if (limit > EDIT_HISTORY_PAGE_SIZE) firstNewRow.current?.focus()
  }, [limit])

  const title = t('View edit history')
  return h(Dialog, { title, label: title, size: 'sm', leaving, onClose, focusTrap: true, portal: true },
    h('ul', { className: 'dsb-agent-edit-history' }, history.versions.slice(-limit).reverse().map((version, offset) => {
      const index = history.versions.length - offset - 1
      const next = history.versions[index + 1]
      const current = version.executionId === history.executionId
      const selected = version.executionId === executionId
      return h(ConversationEditHistoryRow, {
        key: version.executionId,
        sessionId, agentId, readConversation, leaving, selected,
        version: version.executionId,
        seq: next?.parentExecutionId === version.executionId ? next.beforeSeq : undefined,
        label: t(current ? 'Version {version} (current)' : 'Version {version}', { version: index + 1 }),
        buttonRef: offset === limit - EDIT_HISTORY_PAGE_SIZE ? firstNewRow : undefined,
        onChoose: () => {
          onClose()
          if (selected) return
          if (current) onOpenSession(sessionId)
          else onOpenSession(sessionId, { executionId: version.executionId })
        },
      })
    }), limit < history.versions.length ? h('li', { className: 'dsb-agent-edit-history-more' },
      h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm',
        disabled: leaving,
        onClick: () => setLimit(limit + EDIT_HISTORY_PAGE_SIZE),
      }, t('Load more'))) : null))
}

export function ClassicHeader({
  sessionId,
  executionId = sessionId,
  agent,
  useSessions,
  useSessionStatus,
  useUi,
  useRoster,
  actions,
  readOnly = false,
  sidebarWide = true,
  controls = null,
}) {
  const [deleting, setDeleting] = useState(null)
  const hasRow = useSessions(list => list.byId[sessionId] !== undefined)
  const title = useSessions((list) => {
    const row = list.byId[sessionId]
    if (!row || row.blank === true) return ''
    return row.displayTitle || row.title || ''
  })
  const blank = useSessions((list) => {
    const row = list.byId[sessionId]
    if (!row) return true
    if (row.blank !== true) return false
    const outline = row.projectionValues?.turnOutline
    return !Array.isArray(outline) || outline.length === 0
  })
  const running = (useSessionStatus ?? useNoStatus)(map => map.get(executionId)?.running === true) && !readOnly
  const renaming = (useUi ?? useNoUi)(value => value.renameAgent === sessionId)
  const panelView = (useUi ?? useNoUi)(value => (value.details ? value.view : null))
  const browserEnabled = (useRoster ?? useNoRoster)(value => value.browser !== false)
  const moreRef = useRef(null)
  const inputRef = useRef(null)
  const settledRef = useRef(false)
  const inlineRename = !readOnly && Boolean(agent) && renaming && !sidebarWide

  useLayoutEffect(() => {
    if (!inlineRename) { settledRef.current = false; return }
    settledRef.current = false
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [inlineRename])

  const named = !blank && title.trim() !== ''
  const label = named ? title : t('New session')
  const canToggleRightPanel = typeof actions?.toggleRightPanel === 'function' || typeof actions?.openFiles === 'function'
  const canToggleBrowser = browserEnabled && (typeof actions?.toggleBrowser === 'function' || typeof actions?.openBrowser === 'function')
  const history = agent?.conversationVersions?.[sessionId]
  const canViewHistory = history?.versions?.length > 1 && typeof actions?.openAgentSession === 'function'
  const historyOnly = readOnly && canViewHistory && executionId !== history.executionId
  const showActions = (!readOnly || historyOnly) && Boolean(agent) && hasRow && !blank
  const [editHistoryOpen, setEditHistoryOpen] = useState(false)
  const [shownEditHistory, historyLeaving] = useLinger(editHistoryOpen && canViewHistory ? history : null, 160)
  const editHistoryVisible = Boolean(shownEditHistory)
  const editHistoryWasVisible = useRef(false)
  useEffect(() => {
    const trigger = moreRef.current
    const doc = trigger?.ownerDocument
    if (!editHistoryVisible && editHistoryWasVisible.current && doc?.activeElement === doc?.body) {
      trigger?.focus({ preventScroll: true })
    }
    editHistoryWasVisible.current = editHistoryVisible
  }, [editHistoryVisible])

  const toolbar = h('div', { className: 'dsb-classic-bar-tools' },
    inlineRename ? null : controls,
    !inlineRename && controls && (canToggleBrowser || canToggleRightPanel)
      ? h('span', { className: 'dsb-classic-tools-divider', 'aria-hidden': true }) : null,
    canToggleBrowser ? h('button', {
      type: 'button',
      className: 'bt-icon-btn dsb-classic-bar-tool',
      'aria-label': t('Toggle Bot browser'),
      'aria-pressed': panelView === 'browser',
      title: t('Toggle Bot browser'),
      onClick: () => {
        if (typeof actions.toggleBrowser === 'function') actions.toggleBrowser(CLASSIC_BROWSER_OWNER)
        else actions.openBrowser?.(CLASSIC_BROWSER_OWNER)
      },
    }, h(GlobeIcon)) : null,
    canToggleRightPanel ? h('button', {
      type: 'button',
      className: 'bt-icon-btn dsb-classic-bar-tool',
      'aria-label': t('Toggle right panel'),
      'aria-pressed': panelView === 'workspace',
      title: t('Toggle right panel'),
      onClick: () => {
        if (typeof actions.toggleRightPanel === 'function') actions.toggleRightPanel()
        else actions.openFiles?.()
      },
    }, h(FolderIcon)) : null)

  if (inlineRename) {
    const commit = (keep) => {
      if (settledRef.current) return
      settledRef.current = true
      const value = inputRef.current?.value ?? ''
      if (!keep || value.trim() === '' || value.trim() === title) {
        actions.endAgentRename?.()
        return
      }
      void (async () => {
        try {
          await actions.renameAgentSession(agent.id, sessionId, value)
          actions.endAgentRename?.()
        } catch (error) {
          settledRef.current = false
          actions.reportError?.(error, 'agent-rename')
        }
      })()
    }
    return h('header', { className: 'dsb-classic-bar dsb-classic-bar-editing' },
      h('div', { className: 'dsb-classic-bar-edit' },
        h('input', {
          ref: inputRef,
          className: 'bt-input dsb-classic-bar-input',
          defaultValue: title,
          placeholder: t('New session'),
          'aria-label': t('Rename'),
          onKeyDown: (event) => {
            if (event.nativeEvent?.isComposing) return
            if (event.key === 'Enter') commit(true)
            else if (event.key === 'Escape') {
              event.stopPropagation()
              commit(false)
            }
          },
          onBlur: () => commit(true),
        })),
      toolbar)
  }

  const openActionsMenu = (event) => {
    event.stopPropagation()
    const rect = moreRef.current?.getBoundingClientRect?.()
    const x = rect ? Math.round(rect.left) : event.clientX
    const y = rect ? Math.round(rect.bottom + 6) : event.clientY
    actions.openMenu?.({
      kind: 'agent-session', id: sessionId, agentId: agent.id, x, y, trigger: moreRef.current, focusFirst: event.detail === 0,
      historyOnly,
      onConfirmDelete: typeof actions.deleteAgentSession === 'function' ? () => setDeleting({ agentId: agent.id, sessionId, title: label }) : undefined,
      onOpenEditHistory: canViewHistory ? () => {
        moreRef.current?.focus({ preventScroll: true })
        setEditHistoryOpen(true)
      } : undefined,
    })
  }

  if (blank) {
    return h('header', { className: 'dsb-classic-bar', 'data-blank': '' }, toolbar)
  }

  return h('header', {
    className: 'dsb-classic-bar',
    'data-has-actions': showActions ? '' : undefined,
  },
  h('div', { className: 'dsb-classic-bar-heading' },
    h('span', { className: 'dsb-classic-bar-title', title: label }, label),
    running ? h('span', { className: 'dsb-classic-bar-dot', 'aria-hidden': true }) : null,
    showActions ? h('button', {
      ref: moreRef,
      type: 'button',
      className: 'dsb-classic-bar-more',
      'aria-label': t('Session actions'),
      'aria-haspopup': 'menu',
      title: t('Session actions'),
      onClick: openActionsMenu,
    }, h(DotsIcon)) : null),
  toolbar,
  deleting ? h(DeleteAgentSessionDialog, {
    sessionTitle: deleting.title, readOnly, close: () => setDeleting(null),
    remove: () => actions.deleteAgentSession(deleting.agentId, deleting.sessionId),
  }) : null,
  shownEditHistory ? h(ConversationEditHistory, {
    sessionId, executionId, agentId: agent.id, history: shownEditHistory, leaving: historyLeaving,
    readConversation: actions.readConversation,
    onClose: () => setEditHistoryOpen(false), onOpenSession: actions.openAgentSession,
  }) : null)
}

export function AgentEmptyHero({ cwd, sessionId = null, actions, readOnly = false, noSession = false }) {
  const folderName = folderBaseName(cwd)
  const canOpenFiles = typeof actions?.openFiles === 'function'
  const canSwitchFolder = !readOnly && !noSession
    && typeof actions?.setClassicWorkDir === 'function'
    && typeof actions?.folders === 'function'
  const runFolder = promise => Promise.resolve(promise).catch(error => actions?.reportError?.(error, 'folder'))

  return h('div', { className: 'dsb-agent-hero', 'data-agent-hero': '' },
    h('div', { className: 'dsb-agent-hero-head' },
      h('span', { className: 'dsb-agent-hero-mark', style: heroMotion }, h(MoMoMark, { size: 112 })),
      h('h1', { className: 'dsb-agent-hero-title' }, MOMO_AGENT_NAME)),
    noSession
      ? h('button', {
        type: 'button',
        className: 'bt-soft dsb-agent-hero-cta',
        disabled: readOnly,
        onClick: () => {
          void Promise.resolve(actions?.createClassicSession?.()).catch(error => actions?.reportError?.(error, 'agent-session'))
        },
      }, h(PlusIcon), h('span', null, t('New session')))
      : canSwitchFolder
        ? h('div', { className: 'dsb-agent-hero-folder-bar' },
          h(FolderMenu, {
            value: cwd || undefined,
            multiple: false,
            actions,
            run: runFolder,
            disabled: readOnly,
            onPick: path => runFolder(actions.setClassicWorkDir(sessionId, path)),
          }),
          canOpenFiles ? h('button', {
            type: 'button',
            className: 'bt-icon-btn dsb-agent-hero-files-btn',
            'aria-label': t('Files'),
            title: t('Files'),
            onClick: () => actions.openFiles(),
          }, h(FolderIcon)) : null)
        : folderName
          ? (canOpenFiles
              ? h('button', {
                type: 'button',
                className: 'dsb-agent-hero-folder',
                title: cwd,
                'aria-label': `${t('Working folder')}: ${folderName}`,
                onClick: () => actions.openFiles(),
              },
              h('span', { className: 'dsb-agent-hero-folder-ico', 'aria-hidden': true }, h(FolderIcon)),
              h('span', { className: 'dsb-agent-hero-folder-name' }, folderName))
              : h('span', { className: 'dsb-agent-hero-folder is-static', title: cwd },
                h('span', { className: 'dsb-agent-hero-folder-ico', 'aria-hidden': true }, h(FolderIcon)),
                h('span', { className: 'dsb-agent-hero-folder-name' }, folderName)))
          : null)
}
