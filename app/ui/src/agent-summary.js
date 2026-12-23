import { createElement as h, lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { AgentWorkCard } from '../../../ds-bot/src/client/agent-work.js'
import { agentWorkForSession } from '../../../ds-bot/src/client/agent-work-model.js'
import { ChevronLeftIcon, ChevronRightIcon, CloseIcon, DiffIcon, DotsIcon, FileIcon, ImageIcon, PaperclipIcon, PeopleIcon, ReplyIcon, TerminalIcon } from '../../../ds-bot/src/client/icons.js'
import { sessionEventMessageId } from '../../../ds-bot/src/client/message-jump.js'
import { SPRING_SLIDE } from '../../../ds-bot/src/client/motion.js'
import { ESCAPE_PRIORITY, useEscape } from '../../../ds-bot/src/client/overlay-hooks.js'
import { clockLabel } from '../../../ds-bot/src/client/text.js'
import { PopoverMenu, useAnchoredMenu } from '../../../ds-bot/src/client/ui/popover.js'
import { isUserPhoto } from '../../../ds-bot/src/shared/generated-image.js'
import { SummaryIcon } from './agent-summary-button.js'
import { useAgentSummaryChanges } from './agent-summary-changes.js'
import { summaryText as t } from './agent-summary-copy.js'
import { summarizeAgentEvents, trajectoryOverview, visibleAgentEvents } from './agent-summary-model.js'
import { groupAgentSubagents, SubagentAvatar } from './agent-subagents-model.js'
import { backgroundJobTitle, isActiveBackgroundJob, useClassicBackgroundJobs } from './background-job-list.js'
import { JOB_STATUS_LABELS, JobStopButton } from './background-job-panel.js'
import { buildTrajectoryRows } from './classic-trajectory-model.js'
import { ClassicBackgroundJobs } from './classic-sidebar.js'
import { previewImageCache } from './image-cache.js'

const UserAttachments = lazy(() => import('./session-chat.js').then(mod => ({ default: mod.UserAttachments })))
const motion = { '--dsb-summary-ms': `${SPRING_SLIDE.duration}ms`, '--dsb-summary-ease': SPRING_SLIDE.easing }
const place = { top: 'calc(max(var(--bt-titlebar-h,48px), var(--dsb-band,52px)) + 12px + env(safe-area-inset-top,0px))', right: 'max(12px, env(safe-area-inset-right,0px))' }
const notAvailable = () => null
const noSubscription = () => notAvailable
const EMPTY_ROWS = []
const PREVIEW_LIMIT = 2
const PAGE_SIZE = 12

function Row({ id, icon: Icon, leading, label, subtitle, meta, onClick, className = '' }) {
  return h('button', { id, type: 'button', className: `dsb-summary-row ${className}`.trim(), onClick, title: label },
    leading ?? (Icon ? h('span', { className: 'dsb-summary-icon' }, h(Icon)) : null),
    h('span', { className: 'dsb-summary-row-copy' },
      h('span', { className: 'dsb-summary-row-label' }, label),
      subtitle ? h('span', { className: 'dsb-summary-meta' }, subtitle) : null),
    meta === undefined ? null : h('span', { className: 'dsb-summary-meta' }, meta),
    h(ChevronRightIcon))
}

function SourceThumbnail({ entry, sessionId }) {
  const attachmentId = entry.block?.attachment?.attachmentId
  const image = isUserPhoto(entry.block)
  const [loaded, setLoaded] = useState(null)
  useEffect(() => {
    if (!image || !attachmentId || !sessionId) return
    let alive = true
    let release = () => {}
    // Use the transcript's scoped loader and cache, including its off-origin checks.
    void import('./session-chat.js').then(mod => mod.loadAttachmentImage(sessionId, attachmentId)).then(url => {
      if (alive && url) {
        release = previewImageCache.acquire(`${sessionId}::::${attachmentId}:p`, url)
        setLoaded({ sessionId, attachmentId, url })
      }
    }).catch(() => {})
    return () => { alive = false; release() }
  }, [attachmentId, image, sessionId])
  const url = loaded?.sessionId === sessionId && loaded.attachmentId === attachmentId ? loaded.url : null
  return h('span', { className: 'dsb-summary-thumbnail', 'aria-hidden': true },
    url ? h('img', { src: url, alt: '', loading: 'lazy' }) : h(image ? ImageIcon : FileIcon))
}

function SummaryMore({ actions, sessionId, onClose, onJobs }) {
  const menu = useAnchoredMenu(230)
  const item = (key, run) => h('button', { key, type: 'button', role: 'menuitem', onClick: () => { menu.close(); run() } }, t(key))
  return h('span', { className: 'dsb-summary-more' },
    h('button', { ref: menu.button, type: 'button', className: 'bt-icon-btn', title: t('More'),
      'aria-label': t('More'), 'aria-haspopup': 'menu', 'aria-expanded': menu.isOpen,
      onClick: menu.isOpen ? menu.close : menu.open }, h(DotsIcon)),
    h(PopoverMenu, { place: menu.shownPlace, leaving: menu.leaving, menuRef: menu.menu, label: t('More') },
      item('Current capabilities', () => { onClose(true); actions.openSettings('capabilities', sessionId) }),
      item('Change requests and worktrees', () => { onClose(true); actions.setRightPanelTab('forge') }),
      item('Background jobs', onJobs)))
}

function SubagentsEntry({ catalog, onOpen }) {
  const rows = catalog?.rows ?? EMPTY_ROWS
  const grouped = useMemo(() => groupAgentSubagents(rows), [rows])
  const counts = [
    grouped.active.length ? t('{count} active', { count: grouped.active.length }) : '',
    grouped.finished.length ? t('{count} finished', { count: grouped.finished.length }) : '',
    grouped.unavailable.length ? t('{count} unavailable', { count: grouped.unavailable.length }) : '',
  ].filter(Boolean).join(' · ')
  const detail = counts || (catalog?.loading ? t('Loading…') : catalog?.error ? t('Couldn’t load subagents') : t('No subagents'))
  return h('button', {
    type: 'button', className: 'dsb-summary-agents', 'aria-label': t('Session subagents'),
    onClick: onOpen,
  }, h('strong', null, t('Session subagents')),
  h('span', { className: 'dsb-summary-agents-line' },
    rows.length ? h('span', { className: 'dsb-summary-avatar-stack' },
      [...grouped.active, ...grouped.finished, ...grouped.unavailable].slice(0, 4).map(row => h(SubagentAvatar, { key: row.id, row }))) : null,
    h('span', { className: 'dsb-summary-meta' }, detail),
    h(ChevronRightIcon)))
}

function ActivityList({ icon, label, entries, row, showAll }) {
  return h('div', { className: 'dsb-summary-group' },
    h(Row, { label, icon, meta: entries.length, onClick: showAll }),
    entries.slice(0, PREVIEW_LIMIT).map(row))
}

function ChangeTotals({ added, deleted }) {
  return h('span', { className: 'dsb-summary-delta' },
    added > 0 ? h('span', { className: 'bt-changes-add' }, `+${added}`) : null,
    deleted > 0 ? h('span', { className: 'bt-changes-del' }, `−${deleted}`) : null)
}

function changeDescription(state, time) {
  if (state.status === 'loading') return t('Loading…')
  if (state.status === 'error') return t('Couldn’t load workspace changes')
  if (state.status === 'unavailable') return t('These changes are no longer available')
  const total = state.summary?.total
  if (total !== null && total !== undefined) return t(total === 1 ? '{count} file changed' : '{count} files changed', { count: total })
  return Number.isFinite(time) ? clockLabel(time) : undefined
}

function JobsOverview({ state, onOpen, sessionId, readOnly }) {
  const active = state.jobs.filter(isActiveBackgroundJob)
  const detail = state.error ? t('Couldn’t load background jobs')
    : active.length ? t('{count} active', { count: active.length }) : undefined
  return h('div', { className: 'dsb-summary-group' },
    h(Row, {
      icon: TerminalIcon, label: t('Background jobs'), meta: state.jobs.length || undefined,
      subtitle: detail, onClick: () => onOpen(),
    }),
    active.slice(0, PREVIEW_LIMIT).map(job => h('div', { key: job.id, className: 'dsb-summary-job' },
      h(Row, {
        icon: TerminalIcon, label: backgroundJobTitle(job),
        subtitle: t(JOB_STATUS_LABELS[job.status]), onClick: () => onOpen(job.id),
      }),
      job.status === 'running' && !readOnly
        ? h(JobStopButton, { sessionId, jobId: job.id, onStopped: state.refresh }) : null)))
}

export function AgentSummaryDock({ id, open, leaving, sessionId, data, catalog, actions, feed, readOnly, useWork = notAvailable, portalTarget, onClose }) {
  const [view, setView] = useState({ section: 'summary' })
  const paneRef = useRef(null)
  const bodyRef = useRef(null)
  const closeRef = useRef(null)
  const backRef = useRef(null)
  const fromRowRef = useRef(null)
  const restoreRowRef = useRef(false)
  const work = useWork(state => state.agentDelegations)
  const delegations = useMemo(() => agentWorkForSession(work, sessionId), [work, sessionId])
  const hasDelegations = delegations.length > 0
  useEscape(() => onClose(true), open, { priority: ESCAPE_PRIORITY.PANEL + 1 })
  useLayoutEffect(() => {
    if (open) {
      setView({ section: 'summary' })
      closeRef.current?.focus({ preventScroll: true })
    }
  }, [open])
  useLayoutEffect(() => {
    if (!open) return
    if (bodyRef.current) bodyRef.current.scrollTop = 0
    if (view.section !== 'summary') backRef.current?.focus({ preventScroll: true })
    else if (restoreRowRef.current) {
      restoreRowRef.current = false
      const previous = fromRowRef.current
      const trigger = previous?.isConnected ? previous : previous?.id && paneRef.current?.ownerDocument.getElementById(previous.id)
      const target = trigger || closeRef.current
      target?.focus({ preventScroll: true })
    }
  }, [view.section, open])
  useLayoutEffect(() => {
    if (paneRef.current) paneRef.current.inert = leaving
  }, [leaving])
  useLayoutEffect(() => {
    if (view.section === 'delegations' && !hasDelegations) {
      restoreRowRef.current = true
      setView({ section: 'summary' })
    }
  }, [view.section, hasDelegations])
  const source = data?.rootTrajectory
  const snapshot = useSyncExternalStore(source?.subscribe ?? noSubscription, source?.getSnapshot ?? notAvailable)
  const state = snapshot?.sessionId === sessionId ? snapshot : null
  const events = useMemo(() => visibleAgentEvents(state?.events, state?.hiddenTurns), [state?.events, state?.hiddenTurns])
  const { deliverables, sources, changes } = useMemo(() => summarizeAgentEvents(events), [events])
  const latestChange = changes[0]
  const changeState = useAgentSummaryChanges({ sessionId, seq: latestChange?.seq, enabled: open || leaving })
  const jobs = useClassicBackgroundJobs(sessionId, feed, open || leaving)
  const trace = useMemo(() => buildTrajectoryRows(events), [events])
  const overview = useMemo(() => trajectoryOverview(events, trace), [events, trace])
  const traceMeta = [t('{count} steps', { count: overview.count }), Number.isFinite(overview.elapsedMs) ? `${Math.round(overview.elapsedMs / 1000)} s` : ''].filter(Boolean).join(' · ')
  const [listLimit, setListLimit] = useState(PAGE_SIZE)
  const [historyLimit, setHistoryLimit] = useState(PAGE_SIZE)

  const sections = {
    summary: 'Session summary', sources: 'Sources and attachments', deliverables: 'Deliverables',
    attachment: view.entry?.generated ? 'Deliverables' : 'Sources and attachments',
    changes: 'Workspace changes', jobs: 'Background jobs', delegations: 'Team delegations',
  }
  const setSection = (section, details) => {
    if (view.section === 'summary') fromRowRef.current = paneRef.current?.ownerDocument.activeElement
    setListLimit(PAGE_SIZE)
    setHistoryLimit(PAGE_SIZE)
    setView({ section, ...details })
  }
  const returnUp = () => {
    if (view.section === 'attachment' && view.from !== 'summary') setView({ section: view.from })
    else { restoreRowRef.current = true; setView({ section: 'summary' }) }
  }
  const handOff = next => { onClose(true); return next() }
  const openSource = (entry, from) => {
    if (entry.path) handOff(() => actions.openFile({ path: entry.path, sessionId }))
    else {
      if (view.section === 'summary') fromRowRef.current = paneRef.current?.ownerDocument.activeElement
      setView({ section: 'attachment', entry, from })
    }
  }
  const fileRow = (entry, from) => h(Row, { key: entry.key, className: 'dsb-summary-detail-row',
    label: entry.name || (entry.block?.type === 'image' ? t('Image') : t('File')),
    subtitle: entry.generated ? t('Generated image') : undefined,
    leading: h(SourceThumbnail, { entry, sessionId }),
    onClick: () => openSource(entry, from),
  })
  const openChanges = async (entry, file) => {
    const target = { sessionId, seq: entry.seq }
    if (file) target.initialFileIndex = file.index
    if (await actions.openChanges(target)) onClose(true)
  }
  const changeFileRow = file => h(Row, {
    key: file.index, icon: FileIcon, label: file.name, className: 'dsb-summary-detail-row',
    meta: h(ChangeTotals, file), onClick: () => void openChanges(latestChange, file),
  })
  const showMore = (count, setLimit = setListLimit) => count > 0 ? h(Row, {
    label: t('Show {count} more', { count: Math.min(PAGE_SIZE, count) }),
    onClick: () => setLimit(value => value + PAGE_SIZE),
  }) : null
  const hasActivity = deliverables.length || changes.length || jobs.jobs.length || jobs.error
    || catalog?.rows?.length || catalog?.error || sources.length || hasDelegations
  const sectionBody = () => {
    if (view.section === 'jobs') return h(ClassicBackgroundJobs, { sessionId, feed, readOnly, state: jobs, initialJobId: view.jobId })
    if (view.section === 'delegations') return h('div', { className: 'dsb-summary-section dsb-summary-delegations' },
      delegations.map(work => h(AgentWorkCard, { key: work.id, work, sessionId, actions, readOnly })))
    if (view.section === 'sources' || view.section === 'deliverables') {
      const entries = view.section === 'sources' ? sources : deliverables
      return h('div', { className: 'dsb-summary-section' },
        entries.slice(0, listLimit).map(entry => fileRow(entry, view.section)),
        showMore(entries.length - listLimit))
    }
    if (view.section === 'attachment') {
      const entry = view.entry
      return h('div', { className: 'dsb-summary-section dsb-summary-attachment' },
        h(Suspense, { fallback: h('p', { role: 'status' }, t('Loading…')) },
          h(UserAttachments, { attachments: [entry.block], sessionId })),
        entry.generated ? null : h(Row, { icon: ReplyIcon, label: t('Locate message'), onClick: () => {
          if (actions.jumpToAgentMessage(sessionId, { messageId: sessionEventMessageId(entry.seq), role: 'prompt', turn: entry.turn })) onClose(true)
        } }))
    }
    if (view.section === 'changes') {
      if (!latestChange) return null
      const latestFiles = changeState.summary?.files ?? EMPTY_ROWS
      return h('div', { className: 'dsb-summary-section' },
        h('div', { className: 'dsb-summary-change-status', role: 'status' },
          changeDescription(changeState, latestChange.time)),
        latestFiles.slice(0, listLimit).map(changeFileRow),
        showMore(latestFiles.length - listLimit),
        changeState.status === 'error' ? h(Row, { label: t('Retry'), onClick: changeState.retry }) : null,
        changes.length > 1 ? h('div', { className: 'dsb-summary-group' },
          changes.slice(1, historyLimit + 1).map(entry => h(Row, {
            key: entry.seq, icon: DiffIcon, label: t('Earlier workspace changes'),
            subtitle: Number.isFinite(entry.time) ? clockLabel(entry.time) : undefined,
            onClick: () => void openChanges(entry),
          })),
          showMore(changes.length - 1 - historyLimit, setHistoryLimit)) : null)
    }
    return h('div', { className: 'dsb-summary-section dsb-summary-home' },
      deliverables.length ? h(ActivityList, {
        icon: FileIcon, label: t('Deliverables'), entries: deliverables,
        row: entry => fileRow(entry, 'summary'), showAll: () => setSection('deliverables'),
      }) : null,
      jobs.jobs.length || jobs.error ? h(JobsOverview, {
        state: jobs, sessionId, readOnly, onOpen: jobId => setSection('jobs', { jobId }),
      }) : null,
      latestChange ? h('div', { className: 'dsb-summary-group' },
        h(Row, {
          label: t('Workspace changes'), icon: DiffIcon, subtitle: changeDescription(changeState, latestChange.time),
          meta: changeState.summary ? h(ChangeTotals, changeState.summary) : undefined, onClick: () => setSection('changes'),
        }),
        changeState.summary?.files.slice(0, PREVIEW_LIMIT).map(changeFileRow)) : null,
      catalog?.rows?.length || catalog?.error ? h('div', { className: 'dsb-summary-group' }, h(SubagentsEntry, { catalog, onOpen: () => {
        if (actions.openAgentSubagents(sessionId)) onClose(true)
      } })) : null,
      hasDelegations ? h('div', { className: 'dsb-summary-group' },
        h(Row, { id: `${id}-delegations`, label: t('Team delegations'), icon: PeopleIcon, meta: delegations.length, onClick: () => setSection('delegations') })) : null,
      sources.length ? h(ActivityList, {
        icon: PaperclipIcon, label: t('Sources and attachments'), entries: sources,
        row: entry => fileRow(entry, 'summary'), showAll: () => setSection('sources'),
      }) : null,
      !hasActivity ? h('p', { className: 'dsb-summary-empty' }, t(!state || state.loading || catalog?.loading || jobs.loading
        ? 'Loading…' : 'Deliverables and activity will appear here as you work.')) : null,
      overview.count || state?.hasMore ? h('div', { className: 'dsb-summary-group' },
        h(Row, { label: t('Trajectory'), subtitle: traceMeta, icon: SummaryIcon, onClick: () => handOff(() => actions.openSessionTrace(sessionId)) })) : null,
      state?.hasMore && (deliverables.length || sources.length || changes.length) ? h('p', { className: 'dsb-summary-note' }, t('Counts reflect loaded history')) : null)
  }

  return h(PopoverMenu, { id, menuRef: paneRef, className: 'dsb-agent-summary', role: 'region', label: t('Session summary'), place, style: motion, leaving, portalTarget },
    h('div', { className: 'dsb-summary-head' },
      view.section === 'summary' ? h('span', { className: 'dsb-summary-icon' }, h(SummaryIcon))
        : h('button', { ref: backRef, type: 'button', className: 'bt-icon-btn', 'aria-label': view.section === 'attachment' && view.from !== 'summary' ? t('Back to list') : t('Back to summary'), onClick: returnUp }, h(ChevronLeftIcon)),
      h('h2', null, t(sections[view.section])),
      view.section === 'summary' ? h(SummaryMore, { actions, sessionId, onClose, onJobs: () => setSection('jobs') }) : null,
      h('button', { ref: closeRef, type: 'button', className: 'bt-icon-btn', 'aria-label': t('Close summary'), onClick: () => onClose(true) }, h(CloseIcon))),
    h('div', { ref: bodyRef, className: 'dsb-summary-body' }, sectionBody()))
}
