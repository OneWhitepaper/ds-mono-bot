import { Component, createElement as h, Fragment, lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { DeepSeekSignIn } from '../../../ds-bot/src/client/model-menu.js'
import { useOverlaysChunkFailed } from './overlays-shell.js'
import { sendsOnEnter } from '../../../ds-bot/src/client/enter-key.js'
import { ErrorToast } from '../../../ds-bot/src/client/feedback.js'
import { ConnectionIslandPod, HeaderPill, InlineCleanHistory } from '../../../ds-bot/src/client/header.js'
import { DynamicIsland } from '../../../ds-bot/src/client/ui/island.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { ChevronLeftIcon, ChevronRightIcon, SearchIcon, SidebarIcon, SideIcon } from '../../../ds-bot/src/client/icons.js'
import { PendingLearning } from '../../../ds-bot/src/client/learning-card.js'
import { SPRING_SLIDE, useLinger } from '../../../ds-bot/src/client/motion.js'
import { coversConversation, Overlays } from '../../../ds-bot/src/client/overlays.js'
import { ReloadConfirmHost } from '../../../ds-bot/src/client/reload-recovery.js'
import { closeTopCloseLayer, ESCAPE_PRIORITY, useCloseLayer, useEscape, useInert } from '../../../ds-bot/src/client/overlay-hooks.js'
import { BotReturn, TeamSidebar } from '../../../ds-bot/src/client/sidebar.js'
import { activeAgentExecution, currentConversationPart } from '../../../ds-bot/src/client/sources.js'
import { OverlayBoundary } from '../../../ds-bot/src/client/overlay-boundary.js'
import { call } from '../../../ds-bot/src/client/api.js'
import { useCaptionClearance, useDesktopFrame, useNarrowViewport } from './desktop-frame.js'
import { DesktopTitlebar } from './desktop-titlebar.js'
import { useMentions, useTheme } from './desktop-appearance.js'

import { AgentSummaryButton } from './agent-summary-button.js'
import { AgentSessionMode } from './agent-session-mode.js'
import { useAgentSubagents } from './agent-subagents-model.js'
import { createClassicSessionData } from './classic-session-data.js'
import { AgentWorkspaceDialog } from './agent-workspace-dialog.js'
import { AgentEmptyHero, ClassicHeader, ClassicSidebar } from './classic-sidebar.js'
import { hasActiveTodos, TodoIslandPod } from '../../../ds-bot/src/client/todo-island.js'
import { ClassicGoalIslandPod } from './classic-goal-island.js'
import { ChatErrorBoundary } from './error-boundary.js'
import { librarySourceTarget } from './library-page-model.js'
import { getAppLocale } from './locale.js'
import { FLOW_ID, FLOW_NAME, FlowPage, useFlowPlugin } from './momo-flow.js'
import { NavigationRail } from './navigation-rail.js'
import { PluginCenterNav } from './plugin-center-nav.js'
import { pluginRuntime, usePluginPage } from './plugin-runtime.js'
import { createChunkLoader, createRetryableLazy } from './retryable-lazy.js'
import { SAYHAND_ID, SAYHAND_NAME, SayHandPage } from './sayhand.js'
import { ShortcutsDialog, isMacPlatform, matchGlobalShortcut, resolveActiveModal, setLiveShortcutContext } from './shortcuts.js'
import { closeActiveSurface, isSurfaceCloseKeyEvent, isSurfaceReloadKeyEvent, reloadActiveSurface } from './surface-shortcuts.js'
import { SidebarFooterActions, SidebarMainPanel, SidebarSlotRows, useSidebarPanel } from './sidebar-slots.js'
import { attachLazyMouseNavigation } from './lazy-client/mouse-navigation-lazy.js'
import { SHORTCUT_BY_ID, isCommandAvailable, isShortcutRecording, resolveMouseShortcutEvent, shortcutsStore, visibleClassicSessions, visibleSidebarTargets } from '../../../ds-bot/src/client/shortcuts-model.js'
import { MAIN_PANEL_SLOT, RIGHT_PANE_TAB_SLOT, ShellOverlayHost, SlotEntryView, SlotErrorBoundary, slots, useSlotEntries } from './slots.js'
export { ShellOverlayHost }
export { readNarrowViewport, useNarrowViewport } from './desktop-frame.js'
import { createTeam } from './team.js'
import { uiRecovery } from './ui-recovery.js'

import { conversationTitleOf, useWindowTitle } from './window-title.js'

const AGENT_WORKSPACE_LAYOUT = Object.freeze({ minWidth: 236, minChatWidth: 320, defaultWidthRatio: 0.34, maxDefaultWidth: 420, flowBreakpoint: 720, widthKey: 'momo.agent.workspace.width' })

const AgentAutomationsPage = lazy(() => import('./agent-automations.js').then(mod => ({ default: mod.AgentAutomationsPage })))
const LazyLibraryPage = createRetryableLazy(
  createChunkLoader(() => import('./library-page.js'), /\/library-page(?:-[^/?#]+)?\.js(?:$|[?#])/i),
  module => module.LibraryPage,
)
const LazyPluginCenter = createRetryableLazy(
  createChunkLoader(() => import('./plugin-center.js'), /\/plugin-center(?:-[^/?#]+)?\.js(?:$|[?#])/i),
  module => module.PluginCenterPage,
)
const LazyChat = createRetryableLazy(
  createChunkLoader(() => import('./chat.js'), /\/chat(?:-[^/?#]+)?\.js(?:$|[?#])/i),
  mod => mod.Chat,
)
export const preloadChat = () => LazyChat.preload?.()

const LazyWorkspacePaneBody = createRetryableLazy(
  createChunkLoader(() => import('./right-panel.js'), /\/right-panel(?:-[^/?#]+)?\.js(?:$|[?#])/i),
  mod => mod.WorkspacePaneBody,
)
const loadRightPanelTabs = createChunkLoader(
  () => import('./right-panel-tabs.js'),
  /\/right-panel-tabs(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const EMPTY_LIST = Object.freeze([])

// Minimal workspace tabs while the right-panel-tabs chunk loads (or failed): an open
// workspace tab must never read as an empty panel (which flips to Details / closes).
const PENDING_TAB_LABELS = { start: 'Start page', files: 'Files', terminal: 'Terminal', changes: 'Changes', trajectory: 'Trajectory', forge: 'Change requests and worktrees' }
function pendingWorkspaceTabs(panel, entries, t) {
  const ids = (Array.isArray(panel?.tabs) ? panel.tabs : (panel?.tab ? [panel.tab] : []))
    .filter(id => typeof id === 'string' && id !== '')
  const collapses = id => panel?.peek === id || (ids.length === 1 && panel?.collapsedPreviewTabs?.includes(id) === true)
  return ids.map((id) => {
    const key = PENDING_TAB_LABELS[id]
    let label
    if (key) label = t(key)
    else if (id?.startsWith?.('preview')) label = String(panel?.previews?.[id]?.path ?? panel?.file ?? '').split(/[\\/]/).pop() || t('Preview')
    else {
      const raw = entries.find(entry => entry && `plugin:${entry.id}` === id)?.meta?.label
      label = (typeof raw === 'function' ? raw() : raw) ?? id
    }
    return collapses(id) ? { id, label, collapses: true } : { id, label }
  })
}
const preloadWorkspacePaneBody = () => LazyWorkspacePaneBody.preload?.()

const LazyAgentSummaryDock = createRetryableLazy(
  createChunkLoader(() => import('./agent-summary.js'), /\/agent-summary(?:-[^/?#]+)?\.js(?:$|[?#])/i),
  mod => mod.AgentSummaryDock,
)
const preloadAgentSummary = () => LazyAgentSummaryDock.preload?.()

const CLASSIC_BROWSER_OWNER = 'classic'

// A dialog or panel that fails closes, and the failure shows as a toast; the window stays.
// One that fails again at once stays closed.
class Contain extends Component {
  constructor(props) {
    super(props)
    this.state = { failed: false }
    this.failedAt = 0
  }

  static getDerivedStateFromError() { return { failed: true } }

  componentDidCatch(error) {
    this.props.onError(error)
    if (Date.now() - this.failedAt > 1000) this.setState({ failed: false })
    this.failedAt = Date.now()
  }

  render() { return this.state.failed ? null : this.props.children }
}

function makeTeamUiHook(useUi, isNarrow, drawerOpen) {
  let lastState = null
  let lastPatched = null
  return function useTeamUi(selector) {
    return useUi((state) => {
      if (!isNarrow || state.leftDrawer === drawerOpen) return selector(state)
      if (state !== lastState) {
        lastState = state
        lastPatched = { ...state, leftDrawer: drawerOpen }
      }
      return selector(lastPatched)
    })
  }
}

function ClassicTitleToggle({ hidden, onToggle }) {
  if (typeof document === 'undefined') return null
  const titlebar = document.documentElement.hasAttribute('data-windows-titlebar')
  if (!titlebar && !hidden) return null
  const label = t(hidden ? 'Expand sidebar' : 'Collapse sidebar')
  return createPortal(h('button', {
    type: 'button',
    className: titlebar ? 'bt-title-toggle' : 'bt-round bt-title-toggle',
    'data-left': hidden ? 'hidden' : 'open',
    'aria-label': label,
    'aria-expanded': !hidden,
    title: label,
    onClick: onToggle,
  }, h(SidebarIcon)), document.body)
}

function HistoryButtons({ useNavigationHistory, onCommand }) {
  const { back, forward } = useNavigationHistory(state => state)
  const backLabel = t('Back in history')
  const forwardLabel = t('Forward in history')
  return h('div', { className: 'dsb-history-buttons', role: 'group', 'aria-label': t('Navigation') },
    h('button', {
      type: 'button', className: 'bt-icon-btn', 'aria-label': backLabel, title: backLabel,
      disabled: !back, onClick: () => onCommand('history-back'),
    }, h(ChevronLeftIcon)),
    h('button', {
      type: 'button', className: 'bt-icon-btn', 'aria-label': forwardLabel, title: forwardLabel,
      disabled: !forward, onClick: () => onCommand('history-forward'),
    }, h(ChevronRightIcon)))
}

const noConn = () => null

// Hosts connection notices, active session todos, and Classic `/goal` status.
export function StandaloneIsland({ useConnection, onReconnect, sessionId = null, todos = null, goal = null, disabled = false, actions = null, onControlsUpdated = null, classic = false }) {
  const useReadConn = useConnection ?? noConn
  const conn = useReadConn(state => state)
  const status = conn && conn.status !== 'connected' ? conn.status : null
  const showTodos = Boolean(classic) && hasActiveTodos(todos)
  const showGoal = Boolean(classic) && Boolean(goal && goal.phase !== 'complete')
  const [todoOpen, setTodoOpen] = useState(false)
  useEffect(() => { setTodoOpen(false) }, [sessionId])
  useEffect(() => {
    if (todoOpen && !showTodos) setTodoOpen(false)
  }, [todoOpen, showTodos])
  const pods = [
    status ? { id: 'connection', node: h(ConnectionIslandPod, { status, onReconnect }), open: false } : null,
    showTodos ? {
      id: 'todo',
      node: h(TodoIslandPod, {
        todos,
        open: todoOpen,
        onToggle: () => setTodoOpen(prev => !prev),
      }),
      open: todoOpen,
    } : null,
    showGoal ? {
      id: 'classic-goal',
      node: h(ClassicGoalIslandPod, {
        sessionId,
        goal,
        disabled,
        actions,
        onUpdated: onControlsUpdated,
      }),
      open: false,
    } : null,
  ].filter(Boolean)
  useEffect(() => {
    if (!classic || pods.length === 0 || typeof document === 'undefined') return undefined
    document.body.dataset.btClassicIsland = pods.length > 1 ? '2' : ''
    return () => { delete document.body.dataset.btClassicIsland }
  }, [classic, pods.length])
  if (pods.length === 0) return null
  const morphKey = pods.map(p => `${p.id}:${p.open ? '1' : '0'}`).join(',') + (status ? `:${status}` : '')
  return h('div', { className: 'dsb-head-conn' },
    h(DynamicIsland, {
      pill: null,
      morphKey,
      expanded: todoOpen && showTodos,
      onClose: () => setTodoOpen(false),
      pods,
    }))
}

export function App({ initialTeam } = {}) {
  const desktopTitlebar = typeof globalThis.dsBotApp?.applicationMenu === 'function'
  const team = useMemo(() => initialTeam?.team ?? createTeam(), [initialTeam])
  useEffect(() => {
    const prestartedStop = initialTeam?.takeStop?.() ?? null
    if (prestartedStop) return prestartedStop
    return team.start()
  }, [team, initialTeam])
  const { hooks, actions } = team
  const views = useMemo(() => ({ ...hooks, actions }), [hooks, actions])
  const sidebarPref = hooks.useLayout(state => state.pref)
  const sidebarWidth = hooks.useLayout(state => state.width)
  const surfaceMode = hooks.useSurface(state => state.mode)
  const shown = hooks.useShown(id => id)
  const automationSessions = hooks.useSessions(value => value.byId)
  const agentRoster = hooks.useRoster(value => value.agents)
  const workspaces = hooks.useSessions(value => value.workspaces)
  const libraryBots = hooks.useRoster(value => value.bots)
  const libraryRooms = hooks.useRoster(value => value.rooms)
  const shortcutsOpen = hooks.useUi(state => state.shortcuts === true)
  const settingsOpen = hooks.useUi(state => Boolean(state.settings))
  const panelOpen = hooks.useUi(state => Boolean(state.details))
  const overlaysChunkFailed = useOverlaysChunkFailed()
  const conversationCovered = hooks.useUi(coversConversation) && !overlaysChunkFailed
  const inboxOpen = hooks.useUi(state => surfaceMode === 'bot' && state.inbox === true && !state.newChat)
  const inboxCount = hooks.useRoster(value => value.inbox?.count ?? 0)
  const [inboxPage, setInboxPage] = useState(null)
  const mainRef = useRef(null)
  useCaptionClearance(mainRef)
  const mainInert = conversationCovered && !inboxOpen
  useInert(mainRef, mainInert)
  const rightPanel = hooks.useUi(state => state.rightPanel)
  const sideCatalog = hooks.useUi(state => state.agentSideCatalog)
  const historyExecutionId = hooks.useUi(state => state.agentHistoryView?.sessionId === shown ? state.agentHistoryView.executionId : null)
  const activeExecutionId = hooks.useRoster(value => activeAgentExecution(value, shown))
  const viewedExecutionId = surfaceMode === 'agent' && historyExecutionId ? historyExecutionId : activeExecutionId
  const viewingHistory = surfaceMode === 'agent' && viewedExecutionId !== activeExecutionId
  const managementSessionId = viewingHistory ? null : shown
  const readOnly = hooks.useRoster(value => Boolean(value.readOnly))
  const rosterReady = hooks.useRoster(value => Boolean(value.ready))
  const registryVersion = hooks.useRegistry(value => value)
  // Activate page-scoped UI plugins lazily as their pages open.
  usePluginPage('chat', Boolean(shown), pluginRuntime)
  usePluginPage('settings', settingsOpen, pluginRuntime)
  usePluginPage('right-panel', panelOpen || Boolean(rightPanel), pluginRuntime)
  // TeamSidebar calls dsBotApp.ready(place) in Bot mode; if the window boots directly into
  // Classic Agent mode (where TeamSidebar is unmounted), signal ready once the team arrives.
  useEffect(() => {
    if (surfaceMode === 'agent' && rosterReady) globalThis.dsBotApp?.ready?.()
  }, [surfaceMode, rosterReady])
  const [localeVersion, setLocaleVersion] = useState(0)
  useEffect(() => {
    const svc = getAppLocale()
    if (!svc?.subscribe) return undefined
    return svc.subscribe(() => {
      setLocaleVersion(v => v + 1)
      void actions.refreshLocale?.()
    })
  }, [actions])
  const startPresetCreator = useCallback(() => {
    void actions.startPresetCreator({ draft: true }).catch(error => actions.reportError(error, 'plugin-creator'))
  }, [actions])
  const dshBridgeProps = useMemo(() => ({
    readOnly,
    surfaceMode,
    localeVersion,
    onRestoredSession: () => actions.refreshClassicSessions?.(),
    onOpenClassicSession: actions.openAgentSession,
    onStartPresetCreator: startPresetCreator,
  }), [readOnly, surfaceMode, localeVersion, actions, startPresetCreator])
  const isNarrow = useNarrowViewport()
  const [drawerOpen, setDrawerOpen] = useState(false)
  const agentPage = hooks.useUi(state => state.agentPage)
  const pluginCenterOpen = hooks.useUi(state => state.pluginCenterOpen === true)
  const [pluginCenterKind, setPluginCenterKind] = useState('plugins')
  const [pluginShortcutsTarget, setPluginShortcutsTarget] = useState(null)
  const { closePluginCenter } = actions
  const libraryRequest = hooks.useUi(state => state.libraryRequest)
  const { closeLibrary } = actions
  const [libraryVisited, setLibraryVisited] = useState(false)
  const libraryOpen = Boolean(libraryRequest && (libraryRequest.mode !== 'reference' || libraryRequest.sessionId === shown))
  useEffect(() => {
    if (libraryRequest?.mode === 'reference' && libraryRequest.sessionId !== shown) closeLibrary(libraryRequest)
  }, [shown, libraryRequest, closeLibrary])
  const workspaceEditor = hooks.useUi(state => state.workspaceEditor)
  const [keptWorkspaceEditor, workspaceLeaving] = useLinger(workspaceEditor, 160)
  const [recoveryTarget, setRecoveryTarget] = useState(() => uiRecovery.takeTarget())
  const sidebarPanelId = hooks.useUi(state => state.sidebarPanelId)
  const flow = useFlowPlugin(actions.openMoMoAccount)
  useLayoutEffect(() => slots.register({ name: MAIN_PANEL_SLOT, key: SAYHAND_ID }, SayHandPage), [])
  const sidebarPanel = useSidebarPanel(slots, sidebarPanelId)
  const flowOpen = sidebarPanel?.component === FlowPage
  const fullPageName = flowOpen ? FLOW_NAME : sidebarPanel?.component === SayHandPage ? SAYHAND_NAME : null
  const fullPageOpen = fullPageName !== null
  const fullPageCovered = drawerOpen || mainInert || settingsOpen || shortcutsOpen || panelOpen
  const sidebarPanelOpen = Boolean(sidebarPanel)
  const { closeSidebarPanel } = actions
  useLayoutEffect(() => {
    actions.setChatCovered(sidebarPanelOpen || Boolean(agentPage) || libraryOpen || pluginCenterOpen)
  }, [actions, sidebarPanelOpen, agentPage, libraryOpen, pluginCenterOpen])
  useEffect(() => {
    if (sidebarPanelId !== null && !sidebarPanel) closeSidebarPanel()
  }, [sidebarPanelId, sidebarPanel, closeSidebarPanel])
  const drawerOpenRef = useRef(drawerOpen)
  drawerOpenRef.current = drawerOpen
  const mobileMenuRef = useRef(null)
  const restoreMobileMenuFocusRef = useRef(false)
  const openDrawer = useCallback(() => {
    drawerOpenRef.current = true
    restoreMobileMenuFocusRef.current = false
    setDrawerOpen(true)
  }, [])
  const closeDrawer = useCallback(({ restoreFocus = false } = {}) => {
    if (!drawerOpenRef.current) {
      if (!restoreFocus) restoreMobileMenuFocusRef.current = false
      return
    }
    drawerOpenRef.current = false
    restoreMobileMenuFocusRef.current = restoreFocus
    setDrawerOpen(false)
  }, [])
  const inClassicMode = surfaceMode === 'agent'
  const openPluginCenter = useCallback(() => {
    closeDrawer()
    actions.openPluginCenter()
  }, [actions, closeDrawer])
  const openFullPage = useCallback(id => {
    closeDrawer()
    actions.openSidebarPanel(id)
  }, [actions, closeDrawer])
  const openFlow = useCallback(() => openFullPage(FLOW_ID), [openFullPage])
  const selectPluginCenterKind = useCallback(kind => {
    setPluginCenterKind(kind)
    closeDrawer({ restoreFocus: true })
  }, [closeDrawer])
  const openLibrary = useCallback(request => {
    if (!actions.openLibrary(request)) return false
    closeDrawer()
    setLibraryVisited(true)
    return true
  }, [actions, closeDrawer])
  const openLibrarySource = useCallback(source => {
    const room = source.kind === 'room' ? team.snapshots.roster().roomsById?.[source.id] : undefined
    const { viewSessionId, target } = librarySourceTarget(source, room)
    if (!viewSessionId) return
    closeLibrary()
    const trace = () => actions.openSessionTrace(source.sessionId, { seq: source.seq, turn: source.turn })
    if (source.kind === 'agent') {
      if (source.rootSessionId) {
        actions.openAgentSession(source.rootSessionId)
        trace()
      } else if (!target.messageId || !actions.openAgentMessageVersion(viewSessionId, target.sourceSessionId, { anchor: target.messageId })) trace()
    } else if (source.kind === 'bot' && source.sessionId !== viewSessionId || source.kind === 'room' && !target.messageId) {
      actions.openSession(viewSessionId)
      trace()
    } else actions.openSession(viewSessionId, target)
  }, [team, actions, closeLibrary])
  useEffect(() => {
    if (libraryOpen && rosterReady) void actions.refreshClassicSessions?.()
  }, [actions, libraryOpen, rosterReady])
  const openInbox = useCallback(() => {
    closeDrawer()
    return actions.openInbox?.()
  }, [actions, closeDrawer])
  const openConversations = useCallback(() => {
    closeLibrary()
    closePluginCenter()
    actions.closeInbox?.()
    closeSidebarPanel()
    actions.closeAgentPage()
    closeDrawer()
  }, [actions, closeDrawer, closeLibrary, closePluginCenter, closeSidebarPanel])
  const renderPluginRows = wide => h(SidebarSlotRows, {
    wide, activePanel: sidebarPanel?.key,
    onSelectPanel: (id) => {
      actions.openSidebarPanel(id)
      closeDrawer({ restoreFocus: true })
    },
  })
  useEffect(() => {
    if (!inClassicMode || !shown || !rosterReady || !actions.isAgentSession(shown)) return
    void actions.refreshAgentSideChats(shown).catch(error => actions.reportError(error, 'side-chat'))
  }, [inClassicMode, shown, rosterReady, actions])
  useEffect(() => { if (!inClassicMode || readOnly) actions.closeAgentWorkspace() }, [inClassicMode, readOnly, actions])
  const page = inClassicMode ? agentPage : null
  const classicHidden = inClassicMode && (fullPageOpen || (!isNarrow && sidebarPref === 'hidden'))
  const sideWidthCss = isNarrow
    ? 'min(288px, calc((100vw - var(--dsb-tool-w)) * .84))'
    : `min(${sidebarWidth}px, max(188px, 18.2vw))`
  useEffect(() => { closeDrawer() }, [shown, surfaceMode, closeDrawer])
  useEffect(() => { if (!isNarrow) closeDrawer() }, [isNarrow, closeDrawer])
  useLayoutEffect(() => {
    if (!isNarrow || drawerOpen || !restoreMobileMenuFocusRef.current) return
    restoreMobileMenuFocusRef.current = false
    const active = typeof document !== 'undefined' ? document.activeElement : null
    if (!active || active === document.body || active === document.documentElement || active.closest?.('.dsb-side,.bt-leftcol')) {
      mobileMenuRef.current?.focus?.()
    }
  }, [isNarrow, drawerOpen])
  useEscape(() => {
    if (drawerOpen) closeDrawer({ restoreFocus: true })
    else if (pluginCenterOpen) closePluginCenter()
    else closeLibrary()
  }, drawerOpen || libraryOpen || pluginCenterOpen, { priority: ESCAPE_PRIORITY.DRAWER })
  useEffect(() => { setDrawerOpen(false) }, [shown, surfaceMode])
  useEffect(() => {
    if (!rosterReady || !recoveryTarget) return
    setRecoveryTarget(null)
    if (recoveryTarget === 'agent:automations' && inClassicMode) actions.openAutomations()
    else if (recoveryTarget.startsWith('settings.section:')) actions.openSettings(recoveryTarget.slice('settings.section:'.length))
  }, [rosterReady, recoveryTarget, inClassicMode, actions])
  useCloseLayer(() => closeDrawer({ restoreFocus: true }), drawerOpen, { priority: ESCAPE_PRIORITY.DRAWER })
  useCloseLayer(closeSidebarPanel, sidebarPanelOpen, { priority: ESCAPE_PRIORITY.DRAWER })
  useCloseLayer(() => closeLibrary(), libraryOpen, { priority: ESCAPE_PRIORITY.DRAWER })
  useCloseLayer(closePluginCenter, pluginCenterOpen, { priority: ESCAPE_PRIORITY.DRAWER })
  const closeActiveTerminalRef = useRef(null)
  const teamSidebarActions = useMemo(() => ({
    ...actions,
    toggleSidebar: undefined,
    setSidebarPref: (pref) => {
      if (isNarrow) {
        if (pref === 'open') openDrawer()
        else closeDrawer({ restoreFocus: true })
      } else actions.setSidebarPref(pref)
    },
    setSidebarWidth: (width) => actions.setSidebarWidth(width),
    setLeftDrawer: (next) => {
      if (isNarrow) {
        if (next) openDrawer()
        else closeDrawer({ restoreFocus: true })
      } else actions.setLeftDrawer(Boolean(next))
    },
    toggleLeftHidden: () => {
      if (isNarrow) {
        if (drawerOpenRef.current) closeDrawer({ restoreFocus: true })
        else openDrawer()
      } else actions.toggleLeftHidden()
    },
    openSession: (...args) => { closeSidebarPanel(); closeDrawer(); return actions.openSession?.(...args) },
    openAgent: (...args) => { closeSidebarPanel(); closeDrawer(); return actions.openAgent?.(...args) },
    openAgentSession: (...args) => { closeSidebarPanel(); closeDrawer(); return actions.openAgentSession?.(...args) },
    newAgentSession: (...args) => { closeSidebarPanel(); closeDrawer(); return actions.newAgentSession?.(...args) },
    openInbox,
    openSettings: (...args) => { closeDrawer(); return actions.openSettings(...args) },
    openMoMoAccount: () => { closeDrawer(); return actions.openMoMoAccount() },
    selectPanel: (...args) => { closeDrawer(); return actions.selectPanel(...args) },
    openNewChat: (...args) => { closeDrawer(); return actions.openNewChat(...args) },
    openPalette: (...args) => { closeDrawer(); return actions.openPalette(...args) },
  }), [actions, isNarrow, openDrawer, closeDrawer, closeSidebarPanel, openInbox])
  const classicSidebarActions = useMemo(() => ({
    ...actions,
    openSettings: teamSidebarActions.openSettings,
    openMoMoAccount: teamSidebarActions.openMoMoAccount,
    selectPanel: teamSidebarActions.selectPanel,
    toggleSidebar: () => {
      if (isNarrow) closeDrawer({ restoreFocus: true })
      else actions.toggleLeftHidden()
    },
    openAgentSession: (...args) => { closeDrawer(); return actions.openAgentSession(...args) },
    openConversationSearch: filters => { closeDrawer(); actions.openConversationSearch(filters) },
    newAgentSession: (...args) => { closeSidebarPanel(); closeDrawer(); actions.closeAgentPage(); return actions.newAgentSession(...args) },
    addAgent: (...args) => { closeSidebarPanel(); closeDrawer(); actions.closeAgentPage(); return actions.addAgent(...args) },
    addAgentWorkspace: async (path) => {
      const result = await actions.addAgentWorkspace(path)
      if (result) { closeSidebarPanel(); closeDrawer(); actions.closeAgentPage() }
      return result
    },
    updateAgentWorkspace: actions.updateAgentWorkspace,
    openAgentPage: (id, subTarget) => {
      closeDrawer()
      if (id === 'automations') return actions.openAutomations()
      if (id === 'plugins') {
        closeSidebarPanel()
        actions.closePanel()
        return actions.openSettings('plugins', subTarget ? `dsh:${subTarget}` : undefined)
      }
    },
  }), [actions, isNarrow, closeDrawer, closeSidebarPanel, teamSidebarActions])
  const useTeamUi = useMemo(
    () => makeTeamUiHook(hooks.useUi, isNarrow, drawerOpen),
    [hooks.useUi, isNarrow, drawerOpen],
  )
  const useOwnFrame = useDesktopFrame({ isNarrow, sidebarWidth, drawerOpen, agent: inClassicMode, classicHidden })
  const effectivePref = fullPageOpen ? 'hidden'
    : isNarrow ? (drawerOpen ? 'open' : 'hidden')
      : (inClassicMode && sidebarPref === 'rail' ? 'open' : sidebarPref)
  const useOwnSidebarPref = useMemo(
    () => selector => selector(effectivePref),
    [effectivePref],
  )
  const browserEnabled = hooks.useRoster(value => value.browser !== false)
  const isNarrowRef = useRef(isNarrow)
  isNarrowRef.current = isNarrow
  const [terminalFocusNonce, setTerminalFocusNonce] = useState(0)
  const [rightPanelRefreshNonce, setRightPanelRefreshNonce] = useState(0)
  const terminalFocusSeqRef = useRef(0)
  const consumeTerminalFocus = useCallback((nonce) => {
    setTerminalFocusNonce(current => (current === nonce ? 0 : current))
  }, [])
  const capabilitiesOf = useCallback((rosterSnap, mode = 'bot') => {
    const classic = mode === 'agent'
    return {
      hasSurface: typeof actions.setSurface === 'function',
      hasBrowser: (typeof actions.toggleBrowser === 'function' || typeof actions.openBrowser === 'function') && rosterSnap?.browser !== false,
      hasInbox: !classic && typeof actions.openInbox === 'function',
      hasDetails: !classic,
      hasMemory: !classic,
      hasGroupSearch: !classic,
    }
  }, [actions])

  const runShortcut = useCallback((hit) => {
    if (!hit) return
    const uiSnap = team.snapshots?.ui?.() ?? {}
    if (hit === 'history-back' || hit === 'history-forward') {
      const modal = resolveActiveModal(uiSnap)
      if (isShortcutRecording() || (modal && !SHORTCUT_BY_ID[hit]?.allowInModal?.includes(modal))) return
      if (actions.navigateHistory?.(hit === 'history-back' ? 'back' : 'forward')) {
        closeDrawer()
      }
      return
    }
    const rosterSnap = team.snapshots?.roster?.() ?? {}
    const sessionsSnap = team.snapshots?.sessions?.() ?? {}
    const statusMap = team.snapshots?.status?.()
    const shownId = team.snapshots?.shown?.() ?? null
    const mode = team.snapshots?.surface?.()?.mode ?? 'bot'
    const isShortcutsOpen = uiSnap.shortcuts === true
    const isSettingsOpen = Boolean(uiSnap.settings)
    const isPaletteOpen = Boolean(uiSnap.palette)
    const focusComposerSoon = () => {
      openConversations()
      const focus = () => {
        if (typeof document === 'undefined') return
        if (document.querySelector('[aria-modal="true"]')) return
        document.querySelector('[data-bt-composer-input]')?.focus?.()
      }
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focus)
      else focus()
    }

    if (hit === 'shortcuts') {
      if (isShortcutsOpen) actions.closeShortcuts()
      else actions.openShortcuts()
      return
    }
    if (isShortcutsOpen) actions.closeShortcuts()
    if (hit === 'palette') {
      if (isPaletteOpen) actions.closePalette()
      else actions.openPalette()
      return
    }
    if (hit === 'settings') {
      if (isSettingsOpen) actions.closeSettings()
      else actions.openSettings()
      return
    }
    if (hit === 'new-chat') {
      if (isSettingsOpen) actions.closeSettings()
      if (mode === 'agent') {
        void Promise.resolve(actions.createClassicSession?.()).catch(error => actions.reportError?.(error, 'agent-session'))
      } else {
        actions.openNewChat('new')
      }
      return
    }
    if (hit === 'sidebar') {
      if (fullPageOpen) return
      if (isNarrowRef.current) {
        if (drawerOpenRef.current) closeDrawer({ restoreFocus: true })
        else openDrawer()
      } else actions.toggleSidebar()
      return
    }
    if (hit === 'switch-surface') {
      if (typeof actions.setSurface === 'function') {
        void Promise.resolve(actions.setSurface(mode === 'agent' ? 'bot' : 'agent')).catch(error => actions.reportError?.(error, 'surface'))
      }
      return
    }
    if (hit === 'inbox') {
      if (mode !== 'bot') return
      if (typeof actions.openInbox === 'function') {
        if (uiSnap.inbox) actions.closeInbox?.()
        else openInbox()
      }
      return
    }
    if (hit === 'browser') {
      if (rosterSnap.browser === false) return
      const targetId = mode === 'agent'
        ? CLASSIC_BROWSER_OWNER
        : ((shownId ? rosterSnap.byId?.[shownId]?.id : null) ?? rosterSnap.mainBotId ?? rosterSnap.bots?.[0]?.id)
      if (typeof actions.toggleBrowser === 'function') {
        if (targetId) actions.toggleBrowser(targetId)
        return
      }
      if (typeof actions.openBrowser !== 'function') return
      const detailsBotId = uiSnap.details ? (rosterSnap.byId?.[uiSnap.details]?.id ?? uiSnap.details) : null
      if (uiSnap.details && uiSnap.view === 'browser' && (mode === 'agent' || !targetId || detailsBotId === targetId)) {
        actions.closePanel()
        return
      }
      if (targetId) actions.openBrowser(targetId)
      return
    }
    if (hit === 'right-panel') {
      if (uiSnap.details) actions.closePanel()
      else actions.toggleRightPanel?.()
      return
    }
    if (hit === 'terminal') {
      if (uiSnap.details && uiSnap.view === 'workspace' && uiSnap.rightPanel?.tab === 'terminal') {
        setTerminalFocusNonce(0)
        actions.closePanel()
      } else if (actions.canOpenTerminal?.() !== false) {
        terminalFocusSeqRef.current += 1
        setTerminalFocusNonce(terminalFocusSeqRef.current)
        actions.setRightPanelTab?.('terminal')
      }
      return
    }
    if (hit === 'details') {
      const target = shownId ? (rosterSnap.byId?.[shownId]?.id ?? rosterSnap.roomsById?.[shownId]?.id) : null
      if (target) actions.toggleDetails?.(target)
      return
    }
    if (hit === 'memory') {
      if (uiSnap.memory) {
        actions.closeMemory?.()
        return
      }
      const target = shownId ? (rosterSnap.byId?.[shownId]?.id ?? rosterSnap.roomsById?.[shownId]?.id) : null
      if (target && rosterSnap.memory !== false) actions.openMemory?.(target)
      return
    }
    if (hit === 'focus-composer') {
      focusComposerSoon()
      return
    }
    if (hit === 'group-search') {
      if (uiSnap.groupSearch) {
        actions.closeGroupSearch?.()
        return
      }
      const room = shownId ? rosterSnap.roomsById?.[shownId] : null
      if (room && typeof actions.openGroupSearch === 'function') actions.openGroupSearch(room.id)
      else actions.openPalette()
      return
    }
    if (hit === 'stop-turn') {
      if (!shownId) return
      const room = rosterSnap.roomsById?.[shownId]
      const bot = rosterSnap.byId?.[shownId]
      const agentId = !bot && !room ? rosterSnap.agentOf?.[shownId] : null
      if (room && typeof actions.stopRoomWork === 'function') {
        if (statusMap && statusMap.get(shownId)?.running !== true) return
        void Promise.resolve(actions.stopRoomWork(room.id)).catch(error => actions.reportError?.(error, 'stop'))
      } else if (bot && typeof actions.stopChat === 'function') {
        if (statusMap && statusMap.get(shownId)?.running !== true) return
        void Promise.resolve(actions.stopChat(bot.id)).catch(error => actions.reportError?.(error, 'stop'))
      } else if (agentId && typeof actions.stopAgent === 'function') {
        const executionId = activeAgentExecution(rosterSnap, shownId)
        if (uiSnap.agentHistoryView?.sessionId === shownId && uiSnap.agentHistoryView.executionId !== executionId) return
        if (statusMap && statusMap.get(executionId)?.running !== true) return
        void Promise.resolve(actions.stopAgent(agentId, executionId)).catch(error => actions.reportError?.(error, 'stop'))
      }
      return
    }
    if (hit === 'prev-chat' || hit === 'next-chat' || hit.startsWith('switch-bot-')) {
      const delta = hit === 'prev-chat' ? -1 : hit === 'next-chat' ? 1 : 0
      const slot = hit.startsWith('switch-bot-') ? Number(hit.slice('switch-bot-'.length)) - 1 : -1
      if (mode === 'agent') {
        const list = visibleClassicSessions(rosterSnap, sessionsSnap.byId)
        if (list.length === 0) return
        let target = null
        if (slot >= 0) target = list[slot] ?? null
        else {
          const currentIndex = list.findIndex(item => item.id === shownId)
          const nextIndex = currentIndex < 0 ? 0 : (currentIndex + delta + list.length) % list.length
          target = list[nextIndex]
        }
        if (target) {
          actions.openAgentSession?.(target.id)
          focusComposerSoon()
        }
        return
      }
      const targets = visibleSidebarTargets(rosterSnap, sessionsSnap.byId, shownId, uiSnap.sectionFolds, { groupBotsAndRooms: true })
      if (targets.length === 0) return
      let target = null
      if (slot >= 0) {
        target = targets[slot] ?? null
      } else {
        const currentEntityId = shownId
          ? (rosterSnap.byId?.[shownId]?.id ?? rosterSnap.roomsById?.[shownId]?.id ?? rosterSnap.agentOf?.[shownId] ?? shownId)
          : null
        const currentIndex = targets.findIndex(item => item.id === currentEntityId)
        const nextIndex = currentIndex < 0 ? 0 : (currentIndex + delta + targets.length) % targets.length
        target = targets[nextIndex]
      }
      if (target) {
        if (target.kind === 'agent') actions.openAgent?.(target.id)
        else actions.openSession(target.id)
        focusComposerSoon()
      }
    }
  }, [team, actions, closeDrawer, openDrawer, openConversations, openInbox, fullPageOpen])

  const activeModalOf = useCallback(resolveActiveModal, [])

  const runShortcutRef = useRef(runShortcut)
  runShortcutRef.current = runShortcut

  const closeActiveNow = useCallback(() => {
    const uiSnap = team.snapshots?.ui?.() ?? {}
    const rosterSnap = team.snapshots?.roster?.() ?? {}
    const surfaceMode = team.snapshots?.surface?.()?.mode ?? 'bot'
    const browserTabsSnap = team.snapshots?.browserTabs?.() ?? {}
    return closeActiveSurface({
      uiSnap,
      rosterSnap,
      surfaceMode,
      browserTabsSnap,
      actions,
      closeTopOverlay: closeTopCloseLayer,
      closeActiveTerminal: () => closeActiveTerminalRef.current?.(),
      isRecording: isShortcutRecording,
    })
  }, [team, actions])

  const reloadActiveNow = useCallback(({ fromBrowserView = false, focusEl = null } = {}) => {
    const uiSnap = team.snapshots?.ui?.() ?? {}
    const rosterSnap = team.snapshots?.roster?.() ?? {}
    const surfaceMode = team.snapshots?.surface?.()?.mode ?? 'bot'
    const browserTabsSnap = team.snapshots?.browserTabs?.() ?? {}
    const resolvedFocus = focusEl ?? (typeof document !== 'undefined' ? document.activeElement : null)
    const inRightPanel = Boolean(resolvedFocus && typeof resolvedFocus.closest === 'function' && resolvedFocus.closest('.bt-panel'))
    return reloadActiveSurface({
      fromBrowserView,
      inRightPanel,
      modal: activeModalOf(uiSnap),
      uiSnap,
      rosterSnap,
      surfaceMode,
      browserTabsSnap,
      actions,
      triggerWorkspaceRefresh: () => setRightPanelRefreshNonce(n => n + 1),
      isRecording: isShortcutRecording,
    })
  }, [team, actions, activeModalOf])

  const closeActiveRef = useRef(closeActiveNow)
  closeActiveRef.current = closeActiveNow
  const reloadActiveRef = useRef(reloadActiveNow)
  reloadActiveRef.current = reloadActiveNow

  useEffect(() => {
    const readContext = () => {
      const uiSnap = team.snapshots?.ui?.() ?? {}
      const rosterSnap = team.snapshots?.roster?.() ?? {}
      const mode = team.snapshots?.surface?.()?.mode ?? 'bot'
      return {
        settingsOpen: Boolean(uiSnap.settings),
        modal: activeModalOf(uiSnap),
        capabilities: capabilitiesOf(rosterSnap, mode),
      }
    }
    const clearLiveContext = setLiveShortcutContext(readContext)
    const onKeyDown = (event) => {
      const isMac = isMacPlatform()
      const focusEl = (typeof document !== 'undefined' ? document.activeElement : null) || event.target
      const inTerminal = Boolean(focusEl && typeof focusEl.closest === 'function' && focusEl.closest('.xterm'))
      if (isSurfaceCloseKeyEvent(event, isMac)) {
        if (!isMac && inTerminal) return
        if (closeActiveRef.current()) {
          event.preventDefault()
          event.stopPropagation()
        }
        return
      }
      if (isSurfaceReloadKeyEvent(event, isMac)) {
        if (!isMac && inTerminal) return
        if (reloadActiveRef.current({ focusEl })) {
          event.preventDefault()
        }
        return
      }
      const ctx = readContext()
      const hit = matchGlobalShortcut(event, ctx)
      if (!hit) return
      event.preventDefault()
      runShortcutRef.current(hit)
    }
    const offMouse = attachLazyMouseNavigation({
      target: window,
      bridge: globalThis.dsBotApp,
      resolveEvent: event => resolveMouseShortcutEvent(event, readContext()),
      onCommand: id => runShortcutRef.current(id),
    })
    window.addEventListener('keydown', onKeyDown)
    return () => {
      offMouse()
      clearLiveContext()
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [team, activeModalOf, capabilitiesOf])

  // Keep Electron's main process aware of active global bindings so shortcuts pressed inside
  // a focused Bot browser WebContentsView still reach the window without churn on chat switches.
  const hasSurfaceCap = typeof actions.setSurface === 'function'
  const hasInboxCap = typeof actions.openInbox === 'function'
  useEffect(() => {
    const bridge = globalThis.dsBotApp
    if (!bridge) return undefined
    const push = () => {
      const rosterSnap = team.snapshots?.roster?.() ?? {}
      const mode = team.snapshots?.surface?.()?.mode ?? 'bot'
      bridge.syncShortcuts?.(shortcutsStore.activeBindings(capabilitiesOf(rosterSnap, mode)))
    }
    push()
    const offStore = shortcutsStore.subscribe(push)
    const offShortcut = bridge.onShortcut?.((id) => {
      if (isShortcutRecording()) return
      const def = SHORTCUT_BY_ID[id]
      const rosterSnap = team.snapshots?.roster?.() ?? {}
      const mode = team.snapshots?.surface?.()?.mode ?? 'bot'
      if (!def || !isCommandAvailable(def, capabilitiesOf(rosterSnap, mode))) return
      const uiSnap = team.snapshots?.ui?.() ?? {}
      const modal = activeModalOf(uiSnap)
      if (modal && !(def.allowInModal && def.allowInModal.includes(modal))) return
      runShortcutRef.current(id)
    })
    const offCloseActive = bridge.onCloseActive?.(() => closeActiveRef.current())
    const offReloadActive = bridge.onReloadActive?.(({ fromBrowserView } = {}) => reloadActiveRef.current({ fromBrowserView }))
    return () => {
      offStore()
      if (typeof offShortcut === 'function') offShortcut()
      if (typeof offCloseActive === 'function') offCloseActive()
      if (typeof offReloadActive === 'function') offReloadActive()
    }
  }, [team, activeModalOf, capabilitiesOf, browserEnabled, hasSurfaceCap, hasInboxCap, inClassicMode])
  const prefs = hooks.useRoster(value => value.prefs)
  const bots = hooks.useRoster(value => value.bots)
  // The open chat's own background, over the team's.
  const chat = hooks.useRoster(value => (shown ? value.byId?.[shown] ?? value.roomsById?.[shown] : undefined))
  const shownAgent = hooks.useRoster((value) => {
    if (!shown || value.byId?.[shown] || value.roomsById?.[shown]) return undefined
    const agentId = value.agentOf?.[shown]
    return agentId ? value.agentsById?.[agentId] : undefined
  })
  usePluginPage('classic-chat', inClassicMode || Boolean(shownAgent), pluginRuntime)
  const shownSessionTitle = hooks.useSessions((list) => {
    if (!shown) return ''
    const row = list.byId?.[shown]
    if (!row || row.blank === true) return ''
    return row.displayTitle || row.title || ''
  })
  useWindowTitle(fullPageName ?? conversationTitleOf({ shown, chat, shownAgent, sessionTitle: shownSessionTitle }))
  useTheme(prefs, chat, actions, registryVersion)
  useMentions(bots, registryVersion)
  const closeOverlays = (error) => {
    actions.closeSettings()
    actions.closeReleaseNotes?.()
    actions.closeMemory()
    actions.closeMenu()
    actions.closePanel()
    actions.closePalette()
    actions.closeVoice()
    actions.closeShortcuts()
    actions.closeSignIn?.()
    actions.closeInbox?.()
    actions.closeOverlay()
    actions.reportError(error, 'overlay')
  }
  const closeWorkspace = useCallback((error) => {
    actions.closePanel()
    actions.reportError(error, 'workspace')
  }, [actions])
  const rightPluginEntries = useSlotEntries(slots, RIGHT_PANE_TAB_SLOT)
  const hasSubjectDetails = Boolean(chat)
  useEffect(() => {
    if (rightPluginEntries.length === 0) return undefined
    let active = true
    let dispose = null
    void import('./lazy-client/right-plugin-bridge.js').then(({ syncPluginSideApps }) => {
      if (active) dispose = syncPluginSideApps(rightPluginEntries)
    }).catch(() => {})
    return () => { active = false; dispose?.() }
  }, [rightPluginEntries])
  const needsRightPanelTabs = Boolean(rightPanel?.tab || (Array.isArray(rightPanel?.tabs) && rightPanel.tabs.length > 0) || rightPluginEntries.length > 0)
  const [rightPanelTabsMod, setRightPanelTabsMod] = useState(null)
  const [rightPanelTabsWave, setRightPanelTabsWave] = useState({ attempt: 0, limit: 2, exhausted: false, retryQueued: false })
  const startedRightPanelAttemptRef = useRef(-1)
  const rightPanelTab = rightPanel?.tab ?? null
  const rightPanelTabsCount = Array.isArray(rightPanel?.tabs) ? rightPanel.tabs.length : 0
  const rightPanelTabsTriggerRef = useRef({
    needs: needsRightPanelTabs,
    panelOpen,
    tab: rightPanelTab,
    tabsCount: rightPanelTabsCount,
    refreshNonce: rightPanelRefreshNonce,
    pluginCount: rightPluginEntries.length,
  })
  useEffect(() => {
    const prev = rightPanelTabsTriggerRef.current
    const next = {
      needs: needsRightPanelTabs,
      panelOpen,
      tab: rightPanelTab,
      tabsCount: rightPanelTabsCount,
      refreshNonce: rightPanelRefreshNonce,
      pluginCount: rightPluginEntries.length,
    }
    rightPanelTabsTriggerRef.current = next
    if (rightPanelTabsMod !== null) return
    if (!needsRightPanelTabs) {
      setRightPanelTabsWave((wave) => {
        // If the panel/tabs stopped needing the chunk while an attempt was already started
        // (e.g. closing mid-final-attempt `attempt === limit`), advance past the detached
        // `?retry=N` attempt now so reopening immediately starts a fresh wave instead of
        // reusing a cached/in-flight failed module URL.
        if (prev.needs && !wave.exhausted && startedRightPanelAttemptRef.current >= wave.attempt) {
          return { attempt: wave.attempt + 1, limit: wave.attempt + 3, exhausted: false, retryQueued: false }
        }
        return wave.retryQueued ? { ...wave, retryQueued: false } : wave
      })
      return
    }
    const openedPanel = next.panelOpen && !prev.panelOpen
    const closedPanel = !next.panelOpen && prev.panelOpen
    const becameNeeded = next.needs && !prev.needs
    const tabChanged = next.panelOpen && next.tab !== prev.tab && next.tab !== null
    const tabsChanged = next.panelOpen && next.tabsCount > prev.tabsCount
    const refreshed = next.panelOpen && next.refreshNonce !== prev.refreshNonce
    const pluginsChanged = next.pluginCount > prev.pluginCount
    const userTrigger = openedPanel || tabChanged || tabsChanged || refreshed
    if (closedPanel) {
      setRightPanelTabsWave(wave => (wave.retryQueued ? { ...wave, retryQueued: false } : wave))
    } else if (userTrigger || pluginsChanged || becameNeeded) {
      setRightPanelTabsWave(wave => {
        if (wave.exhausted) {
          return { attempt: wave.attempt + 1, limit: wave.attempt + 3, exhausted: false, retryQueued: false }
        }
        if (becameNeeded && startedRightPanelAttemptRef.current >= wave.attempt) {
          return { attempt: wave.attempt + 1, limit: wave.attempt + 3, exhausted: false, retryQueued: false }
        }
        // If an earlier wave was already running in flight (e.g. background plugin registration)
        // when the user opened the panel or switched tabs, queue one bounded follow-up wave so
        // the trigger is never silently lost if the in-flight wave fails. Background plugin
        // registration alone only starts a fresh wave when the previous wave already exhausted.
        if (prev.needs && userTrigger && next.panelOpen && !wave.retryQueued) {
          return { ...wave, retryQueued: true }
        }
        return wave
      })
    }
  }, [needsRightPanelTabs, rightPanelTabsMod, panelOpen, rightPanelTab, rightPanelTabsCount, rightPanelRefreshNonce, rightPluginEntries.length])
  useEffect(() => {
    if (!needsRightPanelTabs || rightPanelTabsMod !== null || rightPanelTabsWave.exhausted) return undefined
    let active = true
    const attempt = rightPanelTabsWave.attempt
    const limit = rightPanelTabsWave.limit
    startedRightPanelAttemptRef.current = Math.max(startedRightPanelAttemptRef.current, attempt)
    void loadRightPanelTabs(attempt).then((mod) => {
      if (active) setRightPanelTabsMod(mod)
    }).catch(() => {
      // A failed chunk must not read as an empty tab strip: retry a bounded number of times per wave,
      // and consume at most one queued user trigger wave if the panel was interacted with mid-flight.
      if (!active) return
      setRightPanelTabsWave(wave => {
        if (wave.attempt !== attempt) return wave
        if (attempt < limit) return { ...wave, attempt: attempt + 1 }
        if (wave.retryQueued) {
          return { attempt: wave.attempt + 1, limit: wave.attempt + 3, exhausted: false, retryQueued: false }
        }
        return { ...wave, exhausted: true }
      })
    })
    return () => { active = false }
  }, [needsRightPanelTabs, rightPanelTabsMod, rightPanelTabsWave.attempt, rightPanelTabsWave.limit, rightPanelTabsWave.exhausted])
  const workspaceTabs = useMemo(
    () => (rightPanelTabsMod
      ? rightPanelTabsMod.buildWorkspaceTabs(rightPanel, rightPluginEntries, { hasSubjectDetails })
      : (needsRightPanelTabs ? pendingWorkspaceTabs(rightPanel, rightPluginEntries, t) : EMPTY_LIST)),
    [rightPanelTabsMod, needsRightPanelTabs, rightPanel, rightPluginEntries, localeVersion, hasSubjectDetails],
  )
  const workspacePluginMenuItems = useMemo(
    () => [
      ...(shown && typeof actions.openSessionTrace === 'function' ? [{ key: 'trajectory', icon: SearchIcon, label: t('Trajectory'), onPick: () => actions.openSessionTrace(viewedExecutionId) }] : []),
      ...(inClassicMode && shown && actions.isAgentSession(shown) ? [
        ...(!readOnly && !viewingHistory ? [{ key: 'new-agent-side', icon: SideIcon, label: t('New side conversation'), onPick: () => { void actions.newAgentSideChat(shown) } }] : []),
        ...(sideCatalog?.rootSessionId === shown ? sideCatalog.sessions.map(side => ({ key: `agent-side:${side.id}`, icon: SideIcon, label: side.title || t('Side chat'), onPick: () => actions.openAgentSideChat(side.id) })) : []),
      ] : []),
      ...(rightPanelTabsMod ? rightPanelTabsMod.buildWorkspacePluginMenuItems(rightPluginEntries, tabId => actions.setRightPanelTab(tabId), { hasSubjectDetails }) : EMPTY_LIST),
    ],
    [rightPanelTabsMod, rightPluginEntries, hasSubjectDetails, actions, localeVersion, inClassicMode, shown, viewedExecutionId, viewingHistory, readOnly, sideCatalog],
  )
  useEffect(() => {
    if (terminalFocusNonce > 0 && rightPanel?.tab !== 'terminal') {
      setTerminalFocusNonce(0)
    }
  }, [terminalFocusNonce, rightPanel?.tab])
  const agentSummarySession = inClassicMode && shownAgent && actions.isAgentSession(shown) && !viewingHistory && !page && !sidebarPanelOpen && !pluginCenterOpen ? viewedExecutionId : null
  const classicData = useMemo(() => agentSummarySession ? createClassicSessionData(agentSummarySession) : null, [agentSummarySession])
  const [summaryOwner, setSummaryOwner] = useState(null)
  const summaryButton = useRef(null)
  const summaryId = useId()
  const summaryOpen = Boolean(agentSummarySession && summaryOwner === agentSummarySession && !conversationCovered && !drawerOpen && !libraryOpen)
  const [visibleSummaryOwner, summaryLeaving] = useLinger(summaryOpen ? agentSummarySession : null, SPRING_SLIDE.duration)
  const closeSummary = useCallback((restoreFocus = false) => {
    setSummaryOwner(null)
    if (restoreFocus) summaryButton.current?.focus({ preventScroll: true })
  }, [])
  useEffect(() => {
    if (summaryOwner && !summaryOpen) closeSummary()
  }, [summaryOwner, summaryOpen, closeSummary])
  const subagentsVisible = panelOpen && rightPanel?.tab === 'agent-subagents' && rightPanel.agentSubagents?.sessionId === agentSummarySession
  const catalog = useAgentSubagents({ sessionId: agentSummarySession, data: classicData, team, enabled: summaryOpen || subagentsVisible })
  const agentSubagents = useMemo(() => agentSummarySession ? { sessionId: agentSummarySession, data: classicData, catalog } : null, [agentSummarySession, classicData, catalog])
  const [workspaceDraft, setWorkspaceDraft] = useState(null)
  const [workspaceSlot, setWorkspaceSlot] = useState(null)
  const workspace = useMemo(() => {
    const rawActive = rightPanel?.tab ?? null
    const resolvedActive = rawActive && workspaceTabs.some(tab => tab.id === rawActive)
      ? rawActive
      : ((rawActive === 'preview' || rawActive?.startsWith('preview:')) && workspaceTabs.some(tab => tab.id === 'files')
        ? 'files'
        : (workspaceTabs[0]?.id ?? null))
    return {
      layout: inClassicMode ? AGENT_WORKSPACE_LAYOUT : undefined,
      portalTarget: inClassicMode ? workspaceSlot : undefined,
      tabs: workspaceTabs,
      active: resolvedActive,
      menuItems: workspacePluginMenuItems,
      browserId: inClassicMode && browserEnabled && typeof actions.browserShow === 'function' ? CLASSIC_BROWSER_OWNER : null,
      browserDraft: readOnly || viewingHistory ? null : workspaceDraft,
      preload: preloadWorkspacePaneBody,
      onSelect: tabId => actions.setRightPanelTab(tabId),
      onCloseTab: tabId => actions.closeWorkspaceTab(tabId),
      onCloseOtherTabs: tabId => actions.closeOtherWorkspaceTabs(tabId),
      onCloseTabsToRight: tabId => actions.closeWorkspaceTabsToRight(tabId),
      render: (_activeTabId, visible) => h(Contain, { onError: closeWorkspace },
        h(Suspense, { fallback: null },
          h(LazyWorkspacePaneBody, {
            sessionId: inClassicMode ? viewedExecutionId : shown,
            panel: rightPanel,
            hasSubjectDetails,
            team,
            registry: slots,
            readOnly: readOnly || viewingHistory,
            visible,
            terminalFocusNonce,
            workspaceDraft,
            agentSubagents,
            onConsumeTerminalFocus: consumeTerminalFocus,
            onOpenAgentPlugins: () => classicSidebarActions.openAgentPage('plugins'),
            refreshNonce: rightPanelRefreshNonce,
            closeActiveTerminalRef,
          }))),
    }
  }, [workspaceTabs, workspacePluginMenuItems, hasSubjectDetails, rightPanel, inClassicMode, browserEnabled, actions, closeWorkspace, shown, viewedExecutionId, team, readOnly, viewingHistory, terminalFocusNonce, workspaceDraft, workspaceSlot, agentSubagents, consumeTerminalFocus, rightPanelRefreshNonce, classicSidebarActions])
  const dialogCaps = capabilitiesOf({ browser: browserEnabled }, surfaceMode)
  // Key the conversation by stable Bot/room id so segment rollovers and initial roster
  // hydration on a rolled-over segment both preserve unsent drafts and composer focus.
  const chatKeyRef = useRef({ shown: null, chatId: null, key: null })
  const chatId = chat?.id ?? null
  let chatKey = chatId ?? viewedExecutionId
  let nextChatKeyState = { shown: null, chatId: null, key: null }
  if (shown) {
    const prev = chatKeyRef.current
    const same = prev.key !== null && (
      prev.shown === viewedExecutionId
      || (chatId !== null && prev.chatId === chatId)
    )
    if (same) chatKey = prev.key
    nextChatKeyState = { shown: viewedExecutionId, chatId: same ? (chatId ?? prev.chatId) : chatId, key: chatKey }
  }
  const [viewingSubagent, setViewingSubagent] = useState(false)
  useEffect(() => {
    setViewingSubagent(false)
  }, [chatKey])
  useLayoutEffect(() => {
    chatKeyRef.current = nextChatKeyState
  })
  const activeControlSessionId = hooks.useRoster(roster => {
    if (!shown || roster.roomsById?.[shown]) return null
    return shownAgent ? viewedExecutionId : currentConversationPart(roster, shown)
  })
  const [sessionControlsState, setSessionControlsState] = useState({ sessionId: null, value: null })
  const activeControlSessionRef = useRef(activeControlSessionId)
  activeControlSessionRef.current = activeControlSessionId
  const sessionControls = sessionControlsState.sessionId === activeControlSessionId ? sessionControlsState.value : null
  const updateSessionControls = useCallback((next) => {
    const targetId = activeControlSessionId
    if (!targetId || activeControlSessionRef.current !== targetId) return
    setSessionControlsState(prev => ({
      sessionId: targetId,
      value: typeof next === 'function'
        ? next(prev.sessionId === targetId ? prev.value : null)
        : next,
    }))
  }, [activeControlSessionId])
  const fetchSessionControls = useCallback(() => {
    if (!activeControlSessionId || typeof actions?.sessionControls !== 'function') return
    const targetId = activeControlSessionId
    void Promise.resolve(actions.sessionControls(targetId))
      .then((value) => {
        if (activeControlSessionRef.current === targetId && value) {
          setSessionControlsState({ sessionId: targetId, value })
        }
      })
      .catch(() => {})
  }, [activeControlSessionId, actions])
  const fetchSessionControlsRef = useRef(fetchSessionControls)
  fetchSessionControlsRef.current = fetchSessionControls
  useEffect(() => {
    setSessionControlsState({ sessionId: activeControlSessionId, value: null })
    if (!activeControlSessionId) return undefined
    fetchSessionControlsRef.current()
    let debounceTimer = 0
    const scheduleRefresh = () => {
      if (debounceTimer) return
      debounceTimer = setTimeout(() => {
        debounceTimer = 0
        fetchSessionControlsRef.current()
      }, 250)
    }
    const offFeed = team.chat?.on?.((event, data) => {
      if (event === 'hello' && data?.resumed !== true) {
        if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = 0 }
        fetchSessionControlsRef.current()
      } else if (event === 'live' || event === 'revision') {
        scheduleRefresh()
      }
    })
    return () => {
      if (debounceTimer) clearTimeout(debounceTimer)
      offFeed?.()
    }
  }, [activeControlSessionId, team.chat])
  const chatBody = shown ? h(ChatErrorBoundary, { name: 'chat', resetKey: `${surfaceMode}:${chatKey ?? ''}`, variant: 'pane', actions, onRetry: LazyChat.reset },
    h(Suspense, { fallback: h('p', { className: 'bt-empty', role: 'status' }, t('Loading…')) },
      h(LazyChat, {
        key: chatKey,
        sessionId: shownAgent ? viewedExecutionId : shown,
        agentConversationId: shownAgent ? shown : undefined,
        historicalAgentVersion: viewingHistory,
        team,
        classic: Boolean(shownAgent),
        onViewingSubagentChange: setViewingSubagent,
        onWorkspaceDraftChange: setWorkspaceDraft,
        sharedClassicData: classicData,
        sessionControls,
        onSessionControlsChange: updateSessionControls,
        agentWorkInSummary: Boolean(agentSummarySession),
        onOpenLibrary: openLibrary,
      }))) : null
  const showChatSelection = !page && !libraryOpen && !sidebarPanelOpen && !inboxOpen && !pluginCenterOpen && !conversationCovered
  const classicSidebarVisible = !classicHidden && (!isNarrow || drawerOpen)
  const currentTool = inboxOpen ? 'inbox'
    : libraryOpen ? (libraryRequest?.mode === 'library' ? 'library' : undefined)
      : pluginCenterOpen ? 'plugins'
        : fullPageOpen ? sidebarPanel.key : sidebarPanelOpen ? undefined : page ?? 'conversations'
  const pluginCenterNav = pluginCenterOpen ? h(PluginCenterNav, {
    kind: pluginCenterKind, onSelect: selectPluginCenterKind, shortcutsRef: setPluginShortcutsTarget,
  }) : null
  return h('div', {
    className: 'dsb-frame',
    style: { '--dsb-side-w': sideWidthCss, '--dsb-summary-ms': `${SPRING_SLIDE.duration}ms`, '--dsb-summary-ease': SPRING_SLIDE.easing },
    'data-collapsed': classicHidden ? '' : undefined,
    'data-drawer-open': drawerOpen ? '' : undefined,
    'data-surface': surfaceMode,
    'data-flow-open': flowOpen ? '' : undefined,
    'data-plugin-center-open': pluginCenterOpen ? '' : undefined,
    'data-agent-summary-open': summaryOpen && !panelOpen ? '' : undefined,
    'data-agent-summary-visible': summaryOpen ? '' : undefined,
  },
  desktopTitlebar ? h(DesktopTitlebar, {
    sidebarOpen: isNarrow ? drawerOpen : effectivePref !== 'hidden',
    sidebarDisabled: fullPageOpen,
    onToggleSidebar: teamSidebarActions.toggleLeftHidden,
    onError: actions.reportError,
  }, h(HistoryButtons, { useNavigationHistory: hooks.useNavigationHistory, onCommand: runShortcut })) : null,
  h(NavigationRail, {
    agent: inClassicMode, current: currentTool, inboxCount, settingsOpen, actions: teamSidebarActions,
    onConversations: openConversations,
    onSayHand: () => openFullPage(SAYHAND_ID),
    onAutomations: () => { if (page !== 'automations') classicSidebarActions.openAgentPage('automations'); else closeDrawer() },
    onInbox: () => { if (!inboxOpen) openInbox(); else closeDrawer() },
    onPlugins: openPluginCenter,
    onLibrary: () => { if (currentTool !== 'library') openLibrary(); else closeDrawer() },
    onFlow: flow?.installed ? openFlow : undefined,
  }),
  drawerOpen ? h('div', { className: 'dsb-drawer-scrim', 'aria-hidden': true, onClick: () => closeDrawer({ restoreFocus: true }) }) : null,
  inClassicMode
    ? h(Fragment, null,
      desktopTitlebar || isNarrow || fullPageOpen ? null : h(ClassicTitleToggle, { hidden: classicHidden, onToggle: () => actions.toggleLeftHidden() }),
      h('aside', { className: 'dsb-side', inert: !classicSidebarVisible || undefined },
          h('div', { className: 'dsb-band' }),
          h('div', { className: 'dsb-side-list' },
            pluginCenterNav ?? h(ClassicSidebar, { ...views, actions: classicSidebarActions, wide: true, showChatSelection, allowInlineRename: classicSidebarVisible, pluginRows: renderPluginRows(true) })),
          h('div', { className: 'dsb-side-foot' },
            h(BotReturn, { ...views, wide: true }),
            h(SidebarFooterActions, { wide: true, className: 'dsb-sidebar-footer-actions' }))))
    : h(TeamSidebar, {
      ...views,
      showAgents: false,
      showChatSelection,
      groupBotsAndRooms: true,
      externalNavigation: true,
      navigation: pluginCenterNav,
      useUi: useTeamUi,
      actions: teamSidebarActions,
      useFrame: useOwnFrame,
      useSidebarPref: useOwnSidebarPref,
      wide: effectivePref === 'open',
      hideTitleToggle: desktopTitlebar || isNarrow || fullPageOpen,
      renderPluginRows,
      renderFooterActions: wide => h(SidebarFooterActions, { wide, className: 'dsb-sidebar-footer-actions' }),
    }),
  // The unified right panel makes room by giving `[data-bt-center]` a right margin.
  h('main', { ref: mainRef, className: 'dsb-main', 'data-bt-center': '', 'data-classic': shownAgent || page || (inClassicMode && libraryOpen) ? '' : undefined, 'aria-hidden': mainInert || undefined },
    h('div', { className: 'dsb-band' }),
    !fullPageOpen && (!shown || shownAgent) ? h(StandaloneIsland, {
      useConnection: hooks.useConnection,
      onReconnect: actions.reconnectFeed,
      sessionId: activeControlSessionId,
      todos: !sidebarPanelOpen && shownAgent && !viewingSubagent ? sessionControls?.todos : null,
      goal: !sidebarPanelOpen && shownAgent && !viewingSubagent ? sessionControls?.goal : null,
      disabled: readOnly || viewingHistory,
      actions,
      onControlsUpdated: updateSessionControls,
      classic: Boolean(shownAgent) && !sidebarPanelOpen && !libraryOpen && !page && !pluginCenterOpen,
    }) : null,
    !desktopTitlebar && isNarrow && !drawerOpen && !fullPageOpen ? h('button', {
      ref: mobileMenuRef,
      type: 'button', className: 'dsb-mobile-menu', 'aria-label': t('Expand sidebar'), 'aria-expanded': false,
      onClick: openDrawer,
    }, h(SidebarIcon)) : null,
    inboxOpen ? h('div', { className: 'dsb-inbox-page', ref: setInboxPage }) : null,
    fullPageOpen ? h(SlotEntryView, {
      name: MAIN_PANEL_SLOT, entry: sidebarPanel,
      owner: flowOpen ? { plugin: flow, covered: !flow?.installed || fullPageCovered } : { covered: fullPageCovered },
    }) : sidebarPanel ? h(ChatErrorBoundary, { name: 'sidebar-panel', resetKey: sidebarPanel.key, variant: 'pane', actions },
      h(SidebarMainPanel, { entry: sidebarPanel, onClose: closeSidebarPanel })) : null,
    libraryOpen || libraryVisited ? h(ChatErrorBoundary, { name: 'library', resetKey: libraryOpen, variant: 'pane', actions, onRetry: LazyLibraryPage.reset },
      h(Suspense, { fallback: libraryOpen ? h('p', { className: 'bt-empty', role: 'status' }, t('Loading…')) : null },
        h(LazyLibraryPage, {
          active: libraryOpen,
          request: libraryRequest,
          readOnly,
          roster: { bots: libraryBots, rooms: libraryRooms },
          workspaces,
          pickFolders: actions.libraryFolderPick,
          onClose: closeLibrary,
          onOpenSource: openLibrarySource,
        }))) : null,
    pluginCenterOpen ? h(ChatErrorBoundary, { name: 'plugin-center', resetKey: 'plugin-center', variant: 'pane', actions, onRetry: LazyPluginCenter.reset },
      h(Suspense, { fallback: h('p', { className: 'bt-empty', role: 'status' }, t('Loading…')) },
        h(LazyPluginCenter, {
          kind: pluginCenterKind,
          onSelect: selectPluginCenterKind,
          compact: effectivePref !== 'open',
          shortcutsTarget: pluginShortcutsTarget,
          useRoster: hooks.useRoster,
          actions,
          currentSessionId: managementSessionId,
          surfaceMode,
          onStartPresetCreator: startPresetCreator,
          flow,
          onOpenFlow: openFlow,
        }))) : null,
    page ? h('div', { className: 'dsb-agent-page', key: page },
      h(SlotErrorBoundary, { slotName: `agent:${page}`, resetKey: page },
        h(Suspense, { fallback: h('p', { role: 'status' }, t('Loading…')) },
          page === 'automations' ? h(AgentAutomationsPage, {
            call, readOnly, sessionId: shown, subscribe: team.chat.on,
            onStartDraft: actions.startAutomationDraft,
            sessions: (agentRoster?.[0]?.sessions ?? []).map(id => automationSessions[id] ?? { id }),
            onOpenSession: async id => { await actions.refreshClassicSessions(); classicSidebarActions.openAgentSession(id) },
          }) : null))) : null,
    h('div', { className: 'dsb-conversation-seat', hidden: sidebarPanelOpen || libraryOpen || inboxOpen || pluginCenterOpen || Boolean(page) },
    shown ? h(Fragment, { key: chatKey },
      h('div', { className: shownAgent ? 'dsb-head dsb-head-classic' : 'dsb-head' },
        h(ChatErrorBoundary, { name: 'header', resetKey: `${surfaceMode}:${chatKey ?? ''}`, variant: 'compact', actions },
          shownAgent
            ? h(ClassicHeader, {
              sessionId: shown,
              executionId: viewedExecutionId,
              agent: shownAgent,
              useSessions: hooks.useSessions,
              useSessionStatus: hooks.useSessionStatus,
              useUi: hooks.useUi,
              useRoster: hooks.useRoster,
              actions,
              readOnly: readOnly || viewingHistory,
              sidebarWide: classicSidebarVisible,
              controls: agentSummarySession ? h(Fragment, null,
                h(AgentSessionMode, { key: agentSummarySession, sessionId: agentSummarySession,
                  useSessionStatus: hooks.useSessionStatus, readOnly, settingsOpen, feed: team.chat, actions }),
                h(AgentSummaryButton, {
                  id: summaryId, open: summaryOpen, buttonRef: summaryButton, onWarm: preloadAgentSummary,
                  onToggle: () => summaryOpen ? closeSummary(true) : setSummaryOwner(agentSummarySession),
                })) : null,
            })
            : h(HeaderPill, { ...views, useFrame: useOwnFrame, useSidebarPref: useOwnSidebarPref, sessionId: shown, useSession: team.sessionHook(shown), useConnection: hooks.useConnection, onReconnect: actions.reconnectFeed, PendingLearning, todos: !viewingSubagent ? (sessionControls?.todos ?? null) : null, dockOwnsForegroundApprovals: !viewingSubagent, CleanHistory: InlineCleanHistory }))),
      viewingHistory ? h('div', { className: 'dsb-classic-bar dsb-agent-history-view', role: 'region', 'aria-label': t('Earlier conversation version') },
        h('span', null, t('Earlier conversation version')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openAgentSession(shown) }, t('Return to current version'))) : null,
      shownAgent ? h('div', { className: 'dsb-agent-workspace-slot', ref: setWorkspaceSlot }) : null,
      shownAgent ? h('div', { className: 'dsb-agent-conversation-body' }, chatBody) : chatBody)
      : (inClassicMode
        ? h('div', { className: 'dsb-classic-none' }, h(AgentEmptyHero, { actions, readOnly, noSession: true }))
        : (rosterReady ? h('div', { className: 'bt-empty' }, t('Setting up your Main Bot…')) : null))),
    desktopTitlebar || fullPageOpen ? null : h(HistoryButtons, { useNavigationHistory: hooks.useNavigationHistory, onCommand: runShortcut })),
  visibleSummaryOwner && visibleSummaryOwner === agentSummarySession ? h(ChatErrorBoundary, {
    name: 'agent-summary', key: agentSummarySession, resetKey: agentSummarySession, variant: 'compact',
    actions, onRetry: LazyAgentSummaryDock.reset,
  }, h(Suspense, { fallback: null }, h(LazyAgentSummaryDock, {
    id: summaryId, sessionId: agentSummarySession, leaving: summaryLeaving,
    open: summaryOpen, data: classicData, catalog, sideCatalog, actions, feed: team.chat, readOnly, useWork: hooks.useWork, portalTarget: undefined, onClose: closeSummary,
  }))) : null,
  h(Contain, { onError: closeOverlays },
    h(Overlays, { ...views, inboxPage, useFrame: useOwnFrame, useSidebarPref: useOwnSidebarPref, workspace, dshBridgeProps, currentSessionId: managementSessionId }),
    h(DeepSeekSignIn, views),
    shortcutsOpen ? h(ShortcutsDialog, {
      open: shortcutsOpen,
      enterToSend: sendsOnEnter(prefs),
      classic: inClassicMode,
      ...dialogCaps,
      onCustomize: () => actions.openSettings('shortcuts'),
      onClose: actions.closeShortcuts,
    }) : null,
    h(ShellOverlayHost, { registry: slots, views })),
  keptWorkspaceEditor && inClassicMode && !readOnly ? h(OverlayBoundary, {
    name: 'agent-workspace', active: !workspaceLeaving, actions,
    onDismiss: () => actions.closeAgentWorkspace(),
  }, h(AgentWorkspaceDialog, {
    key: keptWorkspaceEditor.workspace?.id ?? 'add',
    actions: classicSidebarActions, leaving: workspaceLeaving, readOnly, workspace: keptWorkspaceEditor.workspace,
    onClose: () => actions.closeAgentWorkspace(),
    onAdded: result => { keptWorkspaceEditor.onAdded?.(result); actions.closeAgentWorkspace() },
  })) : null,
  h(ReloadConfirmHost),
  h(ErrorToast, views))
}
