import { Component, createElement as h, Fragment, lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { maskOf } from '../../../ds-bot/src/client/characters.js'
import { ComputerIndicator } from '../../../ds-bot/src/client/computer.js'
import { sendsOnEnter } from '../../../ds-bot/src/client/enter-key.js'
import { ErrorToast } from '../../../ds-bot/src/client/feedback.js'
import { ConnectionIslandPod, HeaderPill } from '../../../ds-bot/src/client/header.js'
import { DynamicIsland } from '../../../ds-bot/src/client/ui/island.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { SearchIcon, SidebarIcon, SideIcon } from '../../../ds-bot/src/client/icons.js'
import { inkText, paintCss } from '../../../ds-bot/src/client/inks.js'
import { PendingLearning } from '../../../ds-bot/src/client/learning-card.js'
import { lookOf } from '../../../ds-bot/src/client/mark.js'
import { SPRING_SLIDE, useLinger } from '../../../ds-bot/src/client/motion.js'
import { coversConversation, Overlays } from '../../../ds-bot/src/client/overlays.js'
import { ReloadConfirmHost } from '../../../ds-bot/src/client/reload-recovery.js'
import { closeTopCloseLayer, ESCAPE_PRIORITY, useCloseLayer, useEscape, useInert } from '../../../ds-bot/src/client/overlay-hooks.js'
import { BotReturn, TeamSidebar } from '../../../ds-bot/src/client/sidebar.js'
import { activeAgentExecution, conversationFor } from '../../../ds-bot/src/client/sources.js'
import { installStyles } from '../../../ds-bot/src/client/style-install.js'
import { MENTION_ORIGIN } from '../../../ds-bot/src/client/text.js'
import { effectsOf, flatWidthOf, layoutOf, themeCss, themesOf, widthOf } from '../../../ds-bot/src/client/themes.js'
import { OverlayBoundary } from '../../../ds-bot/src/client/overlay-boundary.js'
import { appearanceCss, backgroundShown, effectiveBackground, onSafeAppearance, pictureUrl, safeAppearance, setPinnedPicture, watchSafeAppearance } from '../../../ds-bot/src/client/appearance.js'
import { call } from '../../../ds-bot/src/client/api.js'
import { readAppearance } from '../../../ds-bot/src/shared/appearance.js'
import { MOMO_DESKTOP_THEME_ID } from '../../src/desktop-theme.mjs'
import { paintMode } from './mode.js'
import { desktopSidebarMetrics } from './agent-layout.js'

import { AgentSummaryButton } from './agent-summary-button.js'
import { useAgentSubagents } from './agent-subagents-model.js'
import { createClassicSessionData } from './classic-session-data.js'
import { AgentWorkspaceDialog } from './agent-workspace-dialog.js'
import { AgentEmptyHero, ClassicHeader, ClassicSidebar } from './classic-sidebar.js'
import { useDshSettingsBridge } from './engine-settings-bridge.js'
import { ChatErrorBoundary } from './error-boundary.js'
import { librarySourceTarget } from './library-page-model.js'
import { getAppLocale } from './locale.js'
import { NavigationRail } from './navigation-rail.js'
import { PluginCenterNav } from './plugin-center-nav.js'
import { pluginRuntime, usePluginPage } from './plugin-runtime.js'
import { buildWorkspacePluginMenuItems, buildWorkspaceTabs } from './right-panel-tabs.js'
import { createChunkLoader, createRetryableLazy } from './retryable-lazy.js'
import { ShortcutsDialog, isMacPlatform, matchGlobalShortcut, resolveActiveModal, setLiveShortcutContext } from './shortcuts.js'
import { closeActiveSurface, isSurfaceCloseKeyEvent, isSurfaceReloadKeyEvent, reloadActiveSurface } from './surface-shortcuts.js'
import { SidebarFooterActions, SidebarMainPanel, SidebarSlotRows, useSidebarPanel } from './sidebar-slots.js'
import { SHORTCUT_BY_ID, isCommandAvailable, isShortcutRecording, shortcutsStore, visibleClassicSessions, visibleSidebarTargets } from '../../../ds-bot/src/client/shortcuts-model.js'
import { RIGHT_PANE_TAB_SLOT, ShellOverlayHost, SlotErrorBoundary, slots, useSlotEntries } from './slots.js'
export { ShellOverlayHost }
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
const preloadWorkspacePaneBody = () => LazyWorkspacePaneBody.preload?.()

const LazyAgentSummaryDock = createRetryableLazy(
  createChunkLoader(() => import('./agent-summary.js'), /\/agent-summary(?:-[^/?#]+)?\.js(?:$|[?#])/i),
  mod => mod.AgentSummaryDock,
)
const preloadAgentSummary = () => LazyAgentSummaryDock.preload?.()

const NARROW_MEDIA_QUERY = '(max-width: 768px)'
export function readNarrowViewport(win = typeof window === 'undefined' ? null : window) {
  if (!win) return false
  if (typeof win.matchMedia === 'function') {
    const mql = win.matchMedia(NARROW_MEDIA_QUERY)
    if (typeof mql?.matches === 'boolean') return mql.matches
  }
  return typeof win.innerWidth === 'number' ? win.innerWidth <= 768 : false
}

// Subscribes ONLY to crossing the 768px narrow breakpoint via `matchMedia`, so continuous
// window resizing within desktop or narrow ranges never re-renders `<App>`.
export function useNarrowViewport(win = typeof window === 'undefined' ? null : window) {
  const [isNarrow, setIsNarrow] = useState(() => readNarrowViewport(win))
  useEffect(() => {
    if (!win) return undefined
    let current = readNarrowViewport(win)
    setIsNarrow(prev => (prev === current ? prev : current))
    if (typeof win.matchMedia === 'function') {
      const mql = win.matchMedia(NARROW_MEDIA_QUERY)
      if (mql) {
        const onChange = (event) => {
          const next = typeof event?.matches === 'boolean' ? event.matches : Boolean(mql.matches)
          if (next === current) return
          current = next
          setIsNarrow(next)
        }
        if (typeof mql.addEventListener === 'function') {
          mql.addEventListener('change', onChange)
          return () => mql.removeEventListener('change', onChange)
        }
        if (typeof mql.addListener === 'function') {
          mql.addListener(onChange)
          return () => mql.removeListener(onChange)
        }
      }
    }
    const onResize = () => {
      const next = typeof win.innerWidth === 'number' ? win.innerWidth <= 768 : false
      if (next === current) return
      current = next
      setIsNarrow(next)
    }
    win.addEventListener?.('resize', onResize)
    return () => win.removeEventListener?.('resize', onResize)
  }, [win])
  return isNarrow
}

function buildOwnFrameSnapshot({ isNarrow, sidebarWidth, drawerOpen, agent, classicHidden }) {
  const vw = typeof window === 'undefined' ? 1280 : window.innerWidth
  const metrics = desktopSidebarMetrics(sidebarWidth, vw, agent, isNarrow)
  return {
    ...metrics,
    collapsedWidth: isNarrow && drawerOpen ? 88 : 0,
    conversationWidth: agent ? (isNarrow || classicHidden ? 0 : metrics.sidebarWidth) : null,
  }
}

const CLASSIC_BROWSER_OWNER = 'classic'

// The team's theme, accent and appearance. The window owns fonts, sizes, window material
// and light or dark here; in DSH those are DSH's settings (docs/plans/2026-11-21-appearance.md).
// Reuses one persistent `<style>` element and diffs every body attribute/custom property
// so roster ticks and chat switches with unchanged theme settings cause 0 style recalcs.
function useTheme(prefs, chat, actions, registryVersion) {
  const [loaded, setLoaded] = useState(0)
  const [safe, setSafe] = useState(safeAppearance)
  const pictureOwnerRef = useRef(null)
  if (pictureOwnerRef.current === null) pictureOwnerRef.current = {}
  const pinnedBackground = effectiveBackground(prefs?.appearance, chat?.background, safe)
  const pinnedPicture = pinnedBackground?.kind === 'image' ? pinnedBackground.image : undefined
  const styleRef = useRef(null)
  const lastCssRef = useRef(null)
  const lastBodyRef = useRef(null)
  useEffect(() => onSafeAppearance((on) => {
    setSafe(on)
    if (on) actions.notice?.(t('Safe appearance: the background and your stylesheet are off in this window. Turn them back on in Settings → Appearance.'))
  }), [])
  useEffect(() => watchSafeAppearance(), [])

  useEffect(() => {
    if (typeof document === 'undefined' || !document.head) return undefined
    const style = document.createElement('style')
    if (style.dataset) style.dataset.dsBot = 'theme'
    else style.setAttribute?.('data-ds-bot', 'theme')
    document.head.append(style)
    styleRef.current = style
    lastCssRef.current = null
    lastBodyRef.current = null
    if (typeof navigator !== 'undefined') {
      const osAgent = navigator.platform || navigator.userAgent || ''
      if (/\bwin/iu.test(osAgent)) document.body.dataset.btOs = 'windows'
      else if (/\bmac/iu.test(osAgent)) document.body.dataset.btOs = 'macos'
    }
    return () => {
      delete document.body.dataset.btMaterial
      delete document.body.dataset.btTheme
      delete document.body.dataset.btBg
      delete document.body.dataset.btMotion
      delete document.body.dataset.btEffects
      delete document.body.dataset.btLayout
      document.body.style.removeProperty('--bt-msg-w')
      document.body.style.removeProperty('--bt-flat-w')
      style.remove()
      if (styleRef.current === style) styleRef.current = null
      lastCssRef.current = null
      lastBodyRef.current = null
    }
  }, [])
  useEffect(() => {
    const style = styleRef.current
    if (!style) return
    const appearance = readAppearance(prefs?.appearance)
    const themes = themesOf(prefs)
    const id = Object.hasOwn(themes, prefs?.theme) ? prefs.theme : MOMO_DESKTOP_THEME_ID
    const theme = themes[id]
    const resolvePicture = id => pictureUrl(id, call, () => setLoaded(count => count + 1))
    const css = themeCss(theme, prefs?.accent) + '\n' + appearanceCss({
      appearance: prefs?.appearance, theme, background: chat?.background, fonts: true, safe,
      pictureUrl: resolvePicture,
    })
    if (css !== lastCssRef.current) {
      style.textContent = css
      lastCssRef.current = css
    }
    const through = backgroundShown({ appearance: prefs?.appearance, background: chat?.background, pictureUrl: resolvePicture, safe })
    const nextMaterial = (appearance.material === false || through) ? 'off' : 'on'
    const nextMotion = prefs?.motion === 'quiet' || prefs?.motion === 'lively' ? prefs.motion : 'normal'
    const nextEffects = effectsOf(prefs)
    const nextLayout = layoutOf(prefs)
    const nextMsgW = String(widthOf(prefs) / 100)
    const nextFlatW = String(flatWidthOf(prefs) / 100)
    const prev = lastBodyRef.current
    if (!prev || prev.through !== through) {
      if (through) document.body.dataset.btBg = ''
      else delete document.body.dataset.btBg
    }
    if (!prev || prev.theme !== id) document.body.dataset.btTheme = id
    if (!prev || prev.material !== nextMaterial) document.body.dataset.btMaterial = nextMaterial
    if (!prev || prev.motion !== nextMotion) document.body.dataset.btMotion = nextMotion
    if (!prev || prev.effects !== nextEffects) document.body.dataset.btEffects = nextEffects
    if (!prev || prev.layout !== nextLayout) document.body.dataset.btLayout = nextLayout
    if (!prev || prev.msgW !== nextMsgW) document.body.style.setProperty('--bt-msg-w', nextMsgW)
    if (!prev || prev.flatW !== nextFlatW) document.body.style.setProperty('--bt-flat-w', nextFlatW)
    lastBodyRef.current = { through, theme: id, material: nextMaterial, motion: nextMotion, effects: nextEffects, layout: nextLayout, msgW: nextMsgW, flatW: nextFlatW }
  }, [prefs, chat?.background, safe, loaded, registryVersion])
  useLayoutEffect(() => {
    const owner = pictureOwnerRef.current
    setPinnedPicture(owner, pinnedPicture)
    return () => setPinnedPicture(owner, undefined)
  }, [pinnedPicture])
  const mode = readAppearance(prefs?.appearance).mode
  useEffect(() => paintMode(mode), [mode])
}

// Bot mentions in rendered replies (`.bt-bubble a[href="https://bot.mention.invalid/<id>"]`)
// wear each Bot's accent color and silhouette/avatar mark, matching plugin mode without DSH selectors.
// Reuses one `<style>` element, deduplicates shape mask data URIs into `:root` custom properties
// (shrinking CSSOM size ~15x on large teams), and skips DOM writes when no Bot look changed.
function useMentions(bots, registryVersion) {
  const styleRef = useRef(null)
  const lastSigRef = useRef(null)
  const lastCssRef = useRef('')

  useEffect(() => {
    if (typeof document === 'undefined' || !document.head) return undefined
    const style = installStyles('', 'mentions')
    styleRef.current = style
    lastSigRef.current = null
    lastCssRef.current = ''
    return () => {
      style.remove()
      if (styleRef.current === style) styleRef.current = null
      lastSigRef.current = null
      lastCssRef.current = ''
    }
  }, [])

  useEffect(() => {
    const style = styleRef.current
    if (!style) return
    const list = Array.isArray(bots) ? bots : []
    const sig = `${registryVersion}|${list.map(b => `${b?.id ?? ''}:${b?.color ?? ''}:${b?.avatar?.shape ?? ''}:${b?.avatar?.color ?? ''}:${b?.avatar?.image ?? ''}`).join(';')}`
    if (sig === lastSigRef.current) return
    lastSigRef.current = sig
    const shapeVars = new Map()
    const rules = []
    for (const bot of list) {
      if (!bot?.id) continue
      const anchor = `.bt-bubble a[href="${MENTION_ORIGIN}${bot.id}"]`
      const look = lookOf(bot)
      let mark
      if (look.image) {
        mark = `${anchor}::before{background:center/cover url("${look.image}");-webkit-mask:none;mask:none;border-radius:50%}`
      } else {
        const mask = maskOf(look.shape)
        let varName = shapeVars.get(mask)
        if (!varName) {
          varName = `--bt-mm-${shapeVars.size}`
          shapeVars.set(mask, varName)
        }
        mark = `${anchor}::before{background:${paintCss(look.color)};-webkit-mask-image:var(${varName});mask-image:var(${varName})}`
      }
      rules.push(`${anchor}{color:${inkText(look.color)}}${mark}`)
    }
    const defs = []
    for (const [mask, varName] of shapeVars) {
      defs.push(`${varName}:${mask}`)
    }
    const css = (defs.length > 0 ? `:root{${defs.join(';')}}\n` : '') + rules.join('\n')
    if (css !== lastCssRef.current) {
      style.textContent = css
      lastCssRef.current = css
    }
  }, [bots, registryVersion])
}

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

const noConn = () => null

// Fallback DynamicIsland connection indicator when HeaderPill is not mounted (Classic mode or empty state).
function StandaloneConnectionIsland({ useConnection, onReconnect }) {
  const useReadConn = useConnection ?? noConn
  const conn = useReadConn(state => state)
  const status = conn && conn.status !== 'connected' ? conn.status : null
  if (!status) return null
  return h('div', { className: 'dsb-head-conn' },
    h(DynamicIsland, {
      pill: null,
      morphKey: `conn:${status}`,
      pods: [{ id: 'connection', node: h(ConnectionIslandPod, { status, onReconnect }), open: false }],
    }))
}

export function App({ initialTeam } = {}) {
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
  const paletteOpen = hooks.useUi(state => Boolean(state.palette))
  const panelOpen = hooks.useUi(state => Boolean(state.details))
  const conversationCovered = hooks.useUi(coversConversation)
  const inboxOpen = hooks.useUi(state => surfaceMode === 'bot' && state.inbox === true && !state.newChat)
  const inboxCount = hooks.useRoster(value => value.inbox?.count ?? 0)
  const [inboxPage, setInboxPage] = useState(null)
  const mainRef = useRef(null)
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
  const dshBridge = useDshSettingsBridge(slots, {
    readOnly,
    surfaceMode,
    localeVersion,
    onRestoredSession: () => actions.refreshClassicSessions?.(),
    onOpenClassicSession: actions.openAgentSession,
    onStartPresetCreator: startPresetCreator,
  })
  const isNarrow = useNarrowViewport()
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [agentPage, setAgentPage] = useState(null)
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
  const [workspaceEditor, setWorkspaceEditor] = useState(null)
  const [keptWorkspaceEditor, workspaceLeaving] = useLinger(workspaceEditor, 160)
  const [recoveryTarget, setRecoveryTarget] = useState(() => uiRecovery.takeTarget())
  const [sidebarPanelId, setSidebarPanelId] = useState(null)
  const sidebarPanel = useSidebarPanel(slots, sidebarPanelId)
  const sidebarPanelOpen = Boolean(sidebarPanel)
  const closeSidebarPanel = useCallback(() => setSidebarPanelId(null), [])
  useLayoutEffect(() => {
    actions.setChatCovered(sidebarPanelOpen || Boolean(agentPage) || libraryOpen || pluginCenterOpen)
  }, [actions, sidebarPanelOpen, agentPage, libraryOpen, pluginCenterOpen])
  useEffect(() => { closeSidebarPanel() }, [shown, surfaceMode, closeSidebarPanel])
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
    closeSidebarPanel()
    setAgentPage(null)
    actions.openPluginCenter()
  }, [actions, closeDrawer, closeSidebarPanel])
  const selectPluginCenterKind = useCallback(kind => {
    setPluginCenterKind(kind)
    closeDrawer({ restoreFocus: true })
  }, [closeDrawer])
  const openLibrary = useCallback(request => {
    if (!actions.openLibrary(request)) return false
    closeSidebarPanel()
    closeDrawer()
    setAgentPage(null)
    setLibraryVisited(true)
    return true
  }, [actions, closeSidebarPanel, closeDrawer])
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
  const openComfySource = useCallback(source => {
    if (!source.sessionId) return
    if (source.roomId) {
      if (!source.messageId) return actions.openSession(source.roomId)
      return openLibrarySource({ ...source, kind: 'room', id: source.roomId })
    }
    if (source.botId) {
      const conversation = conversationFor(team.snapshots.roster(), source.sessionId)
      return openLibrarySource({ ...source, kind: 'bot', viewSessionId: conversation?.sessionId })
    }
    return openLibrarySource({ ...source, kind: 'agent', viewSessionId: source.visibleSessionId ?? source.sessionId })
  }, [team, actions, openLibrarySource])
  useEffect(() => {
    if (libraryOpen && rosterReady) void actions.refreshClassicSessions?.()
  }, [actions, libraryOpen, rosterReady])
  const openInbox = useCallback(() => {
    closeSidebarPanel()
    closeDrawer()
    return actions.openInbox?.()
  }, [actions, closeDrawer, closeSidebarPanel])
  const openConversations = useCallback(() => {
    closeLibrary()
    closePluginCenter()
    actions.closeInbox?.()
    closeSidebarPanel()
    setAgentPage(null)
    closeDrawer()
  }, [actions, closeDrawer, closeLibrary, closePluginCenter, closeSidebarPanel])
  const renderPluginRows = wide => h(SidebarSlotRows, {
    wide, activePanel: sidebarPanel?.key,
    onSelectPanel: (id) => {
      closeLibrary()
      closePluginCenter()
      actions.closeInbox?.()
      setAgentPage(null)
      setSidebarPanelId(id)
      closeDrawer({ restoreFocus: true })
    },
  })
  useEffect(() => {
    if (!inClassicMode || !shown || !rosterReady || !actions.isAgentSession(shown)) return
    void actions.refreshAgentSideChats(shown).catch(error => actions.reportError(error, 'side-chat'))
  }, [inClassicMode, shown, rosterReady, actions])
  useEffect(() => { if (!inClassicMode || readOnly) setWorkspaceEditor(null) }, [inClassicMode, readOnly])
  const page = inClassicMode ? agentPage : null
  const classicHidden = inClassicMode && !isNarrow && sidebarPref === 'hidden'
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
  useEffect(() => { setDrawerOpen(false); setAgentPage(null) }, [shown, surfaceMode])
  useEffect(() => {
    if (!rosterReady || !recoveryTarget) return
    setRecoveryTarget(null)
    if (recoveryTarget === 'agent:automations' && inClassicMode) setAgentPage({ id: 'automations' })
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
    openAgentSession: (...args) => { closeSidebarPanel(); closeDrawer(); setAgentPage(null); return actions.openAgentSession(...args) },
    newAgentSession: (...args) => { closeSidebarPanel(); closeDrawer(); setAgentPage(null); return actions.newAgentSession(...args) },
    addAgent: (...args) => { closeSidebarPanel(); closeDrawer(); setAgentPage(null); return actions.addAgent(...args) },
    openAgentWorkspace: onAdded => setWorkspaceEditor({ onAdded }),
    addAgentWorkspace: async (path) => {
      const result = await actions.addAgentWorkspace(path)
      if (result) { closeSidebarPanel(); closeDrawer(); setAgentPage(null) }
      return result
    },
    openAgentPage: (id, subTarget) => {
      closeSidebarPanel()
      closeLibrary()
      closeDrawer()
      actions.closePanel()
      if (id === 'plugins') return actions.openSettings('plugins', subTarget ? `dsh:${subTarget}` : undefined)
      closePluginCenter()
      setAgentPage(previous => ({ id, subTarget, navigationKey: (previous?.navigationKey ?? 0) + 1 }))
    },
  }), [actions, isNarrow, closeDrawer, closeSidebarPanel, closeLibrary, closePluginCenter, teamSidebarActions])
  const useTeamUi = useMemo(
    () => makeTeamUiHook(hooks.useUi, isNarrow, drawerOpen),
    [hooks.useUi, isNarrow, drawerOpen],
  )
  // Bot mode renders `.dsb-frame[data-surface=bot]` as a single column and lets TeamSidebar's
  // portalled `.bt-leftcol` own left offset via `chatRoom.setLeft(pushed)`. Keeping collapsedWidth
  // at 0 on desktop makes `chatRoom.setLeft` the single source of truth for both layout and drag.
  // Backed by an external store so resize updates reach `useFrame` subscribers without re-rendering `<App>`.
  const frameParamsRef = useRef(null)
  frameParamsRef.current = { isNarrow, sidebarWidth, drawerOpen, agent: inClassicMode, classicHidden }
  const ownFrameStoreRef = useRef(null)
  if (ownFrameStoreRef.current === null) {
    const listeners = new Set()
    let snap = buildOwnFrameSnapshot(frameParamsRef.current)
    let raf = 0
    const syncSnap = () => {
      const next = buildOwnFrameSnapshot(frameParamsRef.current)
      if (next.viewport === snap.viewport && next.sidebarWidth === snap.sidebarWidth && next.collapsedWidth === snap.collapsedWidth
        && next.leadingWidth === snap.leadingWidth && next.conversationWidth === snap.conversationWidth) return false
      snap = next
      return true
    }
    const refresh = () => {
      if (!syncSnap()) return
      for (const listener of listeners) listener()
    }
    const onResize = () => {
      if (typeof requestAnimationFrame === 'function') {
        if (raf) return
        raf = requestAnimationFrame(() => { raf = 0; refresh() })
      } else {
        refresh()
      }
    }
    ownFrameStoreRef.current = {
      refresh,
      getSnapshot: () => snap,
      subscribe: (listener) => {
        if (listeners.size === 0) {
          syncSnap()
          if (typeof window !== 'undefined') window.addEventListener('resize', onResize)
        }
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
          if (listeners.size === 0) {
            if (typeof window !== 'undefined') window.removeEventListener('resize', onResize)
            if (raf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(raf); raf = 0 }
          }
        }
      },
    }
  }
  useLayoutEffect(() => {
    ownFrameStoreRef.current?.refresh()
  }, [isNarrow, sidebarWidth, drawerOpen, inClassicMode, classicHidden])
  const useOwnFrame = useCallback((selector) => {
    const store = ownFrameStoreRef.current
    const selectorRef = useRef(selector)
    selectorRef.current = selector
    const lastRef = useRef({ snap: null, value: undefined })
    const getSelected = useCallback(() => {
      const snap = store.getSnapshot()
      if (lastRef.current.snap === snap) return lastRef.current.value
      const next = selectorRef.current(snap)
      if (Object.is(lastRef.current.value, next)) {
        lastRef.current.snap = snap
        return lastRef.current.value
      }
      lastRef.current = { snap, value: next }
      return next
    }, [store])
    return useSyncExternalStore(store.subscribe, getSelected, getSelected)
  }, [])
  const effectivePref = isNarrow
    ? (drawerOpen ? 'open' : 'hidden')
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
  }, [team, actions, closeSidebarPanel, closeLibrary, openConversations, openInbox])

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
    window.addEventListener('keydown', onKeyDown)
    return () => {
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
  useWindowTitle(conversationTitleOf({ shown, chat, shownAgent, sessionTitle: shownSessionTitle }))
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
  const workspaceTabs = useMemo(
    () => buildWorkspaceTabs(rightPanel, rightPluginEntries),
    [rightPanel, rightPluginEntries, localeVersion],
  )
  const workspacePluginMenuItems = useMemo(
    () => [
      ...(shown && typeof actions.openSessionTrace === 'function' ? [{ key: 'trajectory', icon: SearchIcon, label: t('Trajectory'), onPick: () => actions.openSessionTrace(viewedExecutionId) }] : []),
      ...(inClassicMode && shown && actions.isAgentSession(shown) ? [
        ...(!readOnly && !viewingHistory ? [{ key: 'new-agent-side', icon: SideIcon, label: t('New side conversation'), onPick: () => { void actions.newAgentSideChat(shown) } }] : []),
        ...(sideCatalog?.rootSessionId === shown ? sideCatalog.sessions.map(side => ({ key: `agent-side:${side.id}`, icon: SideIcon, label: side.title || t('Side chat'), onPick: () => actions.openAgentSideChat(side.id) })) : []),
      ] : []),
      ...buildWorkspacePluginMenuItems(rightPluginEntries, tabId => actions.setRightPanelTab(tabId)),
    ],
    [rightPluginEntries, actions, localeVersion, inClassicMode, shown, viewedExecutionId, viewingHistory, readOnly, sideCatalog],
  )
  useEffect(() => {
    if (terminalFocusNonce > 0 && rightPanel?.tab !== 'terminal') {
      setTerminalFocusNonce(0)
    }
  }, [terminalFocusNonce, rightPanel?.tab])
  const agentSummarySession = inClassicMode && shownAgent && actions.isAgentSession(shown) && !viewingHistory && !page && !sidebarPanelOpen && !pluginCenterOpen ? viewedExecutionId : null
  const classicData = useMemo(() => agentSummarySession ? createClassicSessionData(agentSummarySession) : null, [agentSummarySession])
  const [summaryOwner, setSummaryOwner] = useState(null)
  const [summarySlot, setSummarySlot] = useState(null)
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
  const [workspaceImageDraft, setWorkspaceImageDraft] = useState(null)
  const [workspaceSlot, setWorkspaceSlot] = useState(null)
  const workspace = useMemo(() => ({
    layout: inClassicMode ? AGENT_WORKSPACE_LAYOUT : undefined,
    portalTarget: inClassicMode ? workspaceSlot : undefined,
    tabs: workspaceTabs,
    active: rightPanel?.tab ?? null,
    menuItems: workspacePluginMenuItems,
    browserId: inClassicMode && browserEnabled && typeof actions.browserShow === 'function' ? CLASSIC_BROWSER_OWNER : null,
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
          team,
          registry: slots,
          readOnly: readOnly || viewingHistory,
          visible,
          terminalFocusNonce,
          imageDraft: workspaceImageDraft,
          agentSubagents,
          onConsumeTerminalFocus: consumeTerminalFocus,
          onOpenAgentPlugins: () => classicSidebarActions.openAgentPage('plugins'),
          refreshNonce: rightPanelRefreshNonce,
          closeActiveTerminalRef,
        }))),
  }), [workspaceTabs, workspacePluginMenuItems, rightPanel, inClassicMode, browserEnabled, actions, closeWorkspace, shown, viewedExecutionId, team, readOnly, viewingHistory, terminalFocusNonce, workspaceImageDraft, workspaceSlot, agentSubagents, consumeTerminalFocus, rightPanelRefreshNonce, classicSidebarActions])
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
  }, [nextChatKeyState.shown, nextChatKeyState.chatId, nextChatKeyState.key])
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
        onImageDraftChange: setWorkspaceImageDraft,
        sharedClassicData: classicData,
        agentWorkInSummary: Boolean(agentSummarySession),
        onOpenLibrary: openLibrary,
      }))) : null
  const showChatSelection = !page && !libraryOpen && !sidebarPanelOpen && !inboxOpen && !pluginCenterOpen && !conversationCovered
  const classicSidebarVisible = !classicHidden && (!isNarrow || drawerOpen)
  const currentTool = inboxOpen ? 'inbox'
    : libraryOpen ? (libraryRequest?.mode === 'library' ? 'library' : undefined)
      : pluginCenterOpen ? 'plugins'
        : sidebarPanelOpen ? undefined : page?.id ?? 'conversations'
  const pluginCenterNav = pluginCenterOpen ? h(PluginCenterNav, {
    kind: pluginCenterKind, onSelect: selectPluginCenterKind, shortcutsRef: setPluginShortcutsTarget,
  }) : null
  return h('div', {
    className: 'dsb-frame',
    style: { '--dsb-side-w': sideWidthCss, '--dsb-summary-ms': `${SPRING_SLIDE.duration}ms`, '--dsb-summary-ease': SPRING_SLIDE.easing },
    'data-collapsed': classicHidden ? '' : undefined,
    'data-drawer-open': drawerOpen ? '' : undefined,
    'data-surface': surfaceMode,
    'data-plugin-center-open': pluginCenterOpen ? '' : undefined,
    'data-agent-summary-open': summaryOpen && !panelOpen ? '' : undefined,
    'data-agent-summary-visible': summaryOpen ? '' : undefined,
  },
  h(NavigationRail, {
    agent: inClassicMode, current: currentTool, inboxCount, settingsOpen, actions: teamSidebarActions,
    onConversations: openConversations,
    onAutomations: () => { if (page?.id !== 'automations') classicSidebarActions.openAgentPage('automations'); else closeDrawer() },
    onInbox: () => { if (!inboxOpen) openInbox(); else closeDrawer() },
    onPlugins: openPluginCenter,
    onLibrary: () => { if (currentTool !== 'library') openLibrary(); else closeDrawer() },
  }),
  drawerOpen ? h('div', { className: 'dsb-drawer-scrim', 'aria-hidden': true, onClick: () => closeDrawer({ restoreFocus: true }) }) : null,
  inClassicMode
    ? h(Fragment, null,
      isNarrow ? null : h(ClassicTitleToggle, { hidden: classicHidden, onToggle: () => actions.toggleLeftHidden() }),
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
      hideTitleToggle: isNarrow,
      renderPluginRows,
      renderFooterActions: wide => h(SidebarFooterActions, { wide, className: 'dsb-sidebar-footer-actions' }),
    }),
  // The unified right panel makes room by giving `[data-bt-center]` a right margin.
  h('main', { ref: mainRef, className: 'dsb-main', 'data-bt-center': '', 'data-classic': shownAgent || page || (inClassicMode && libraryOpen) ? '' : undefined, 'aria-hidden': mainInert || undefined },
    h('div', { className: 'dsb-band' }),
    (!shown || shownAgent) ? h(StandaloneConnectionIsland, { useConnection: hooks.useConnection, onReconnect: actions.reconnectFeed }) : null,
    isNarrow && !drawerOpen ? h('button', {
      ref: mobileMenuRef,
      type: 'button', className: 'dsb-mobile-menu', 'aria-label': t('Expand sidebar'), 'aria-expanded': false,
      onClick: openDrawer,
    }, h(SidebarIcon)) : null,
    inboxOpen ? h('div', { className: 'dsb-inbox-page', ref: setInboxPage }) : null,
    sidebarPanel ? h(ChatErrorBoundary, { name: 'sidebar-panel', resetKey: sidebarPanel.key, variant: 'pane', actions },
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
          onOpenComfySource: openComfySource,
        }))) : null,
    page ? h('div', { className: 'dsb-agent-page', key: page.id },
      h(SlotErrorBoundary, { slotName: `agent:${page.id}`, resetKey: page.subTarget ?? page.id },
        h(Suspense, { fallback: h('p', { role: 'status' }, t('Loading…')) },
          page.id === 'automations' ? h(AgentAutomationsPage, {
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
              controls: agentSummarySession ? h(AgentSummaryButton, {
                id: summaryId, open: summaryOpen, buttonRef: summaryButton, onWarm: preloadAgentSummary,
                onToggle: () => summaryOpen ? closeSummary(true) : setSummaryOwner(agentSummarySession),
              }) : null,
            })
            : h(HeaderPill, { ...views, sessionId: shown, useSession: team.sessionHook(shown), useConnection: hooks.useConnection, onReconnect: actions.reconnectFeed, PendingLearning, dockOwnsForegroundApprovals: !viewingSubagent, showCleanHistory: true }))),
      shownAgent ? h('div', { className: 'dsb-agent-summary-slot' },
        h('div', { className: 'dsb-agent-summary-reveal', ref: setSummarySlot })) : null,
      viewingHistory ? h('div', { className: 'dsb-classic-bar dsb-agent-history-view', role: 'region', 'aria-label': t('Earlier conversation version') },
        h('span', null, t('Earlier conversation version')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openAgentSession(shown) }, t('Return to current version'))) : null,
      shownAgent ? h('div', { className: 'dsb-agent-workspace-slot', ref: setWorkspaceSlot }) : null,
      shownAgent ? h('div', { className: 'dsb-agent-conversation-body' }, chatBody) : chatBody)
      : (inClassicMode
        ? h('div', { className: 'dsb-classic-none' }, h(AgentEmptyHero, { actions, readOnly, noSession: true }))
        : (rosterReady ? h('div', { className: 'bt-empty' }, t('Setting up your Main Bot…')) : null)))),
  visibleSummaryOwner && visibleSummaryOwner === agentSummarySession ? h(ChatErrorBoundary, {
    name: 'agent-summary', key: agentSummarySession, resetKey: agentSummarySession, variant: 'compact',
    actions, onRetry: LazyAgentSummaryDock.reset,
  }, h(Suspense, { fallback: null }, h(LazyAgentSummaryDock, {
    id: summaryId, sessionId: agentSummarySession, leaving: summaryLeaving,
    open: summaryOpen, data: classicData, catalog, actions, feed: team.chat, readOnly, useWork: hooks.useWork, portalTarget: summarySlot, onClose: closeSummary,
  }))) : null,
  h(Contain, { onError: closeOverlays },
    h(Overlays, { ...views, inboxPage, useFrame: useOwnFrame, useSidebarPref: useOwnSidebarPref, workspace, dsh: dshBridge, currentSessionId: managementSessionId }),
    !globalThis.dsBotApp?.computer ? h(ComputerIndicator, views) : null,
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
    onDismiss: () => setWorkspaceEditor(null),
  }, h(AgentWorkspaceDialog, {
    actions: classicSidebarActions, leaving: workspaceLeaving, readOnly,
    onClose: () => setWorkspaceEditor(null),
    onAdded: result => { keptWorkspaceEditor.onAdded?.(result); setWorkspaceEditor(null) },
  })) : null,
  h(ReloadConfirmHost),
  h(ErrorToast, views))
}
