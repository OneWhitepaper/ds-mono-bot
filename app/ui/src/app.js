import { Component, createElement as h, Fragment, lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { sendsOnEnter } from '../../../ds-bot/src/client/enter-key.js'
import { ErrorToast } from '../../../ds-bot/src/client/feedback.js'
import { HeaderPill } from '../../../ds-bot/src/client/header.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { DiffIcon, SidebarIcon } from '../../../ds-bot/src/client/icons.js'
import { Overlays } from '../../../ds-bot/src/client/overlays.js'
import { OverlayBoundary } from '../../../ds-bot/src/client/overlay-boundary.js'
import { useEscape } from '../../../ds-bot/src/client/overlay-hooks.js'
import { useLinger } from '../../../ds-bot/src/client/motion.js'
import { BotReturn, TeamSidebar, YouAvatar } from '../../../ds-bot/src/client/sidebar.js'
import { effectsOf, flatWidthOf, layoutOf, themeCss, themesOf, widthOf } from '../../../ds-bot/src/client/themes.js'
import { appearanceCss, onSafeAppearance, pictureUrl, safeAppearance, watchSafeAppearance } from '../../../ds-bot/src/client/appearance.js'
import { call } from '../../../ds-bot/src/client/api.js'
import { readAppearance } from '../../../ds-bot/src/shared/appearance.js'
import { MOMO_DESKTOP_THEME_ID } from '../../src/desktop-theme.mjs'
import { paintMode } from './mode.js'
import { AgentPermissions } from './agent-permissions.js'
import { AgentWorkspaceDialog } from './agent-workspace-dialog.js'
import { Chat } from './chat.js'
import { AgentEmptyHero, ClassicHeader, ClassicSidebar } from './classic-sidebar.js'
import { useDshSettingsBridge } from './engine-settings-bridge.js'
import { getAppLocale } from './locale.js'
import { WorkspacePaneBody, buildWorkspaceTabs } from './right-panel.js'
import { ShortcutsDialog, matchGlobalShortcut } from './shortcuts.js'
import { RIGHT_PANE_TAB_SLOT, SHELL_OVERLAY_SLOT, SlotErrorBoundary, slots, useSlotEntries } from './slots.js'
import { createTeam } from './team.js'
import { uiRecovery } from './ui-recovery.js'

const AgentAutomationsPage = lazy(() => import('./agent-automations.js').then(mod => ({ default: mod.AgentAutomationsPage })))

// The team's theme, accent and appearance. The window owns fonts, sizes, window material
// and light or dark here; in DSH those are DSH's settings (docs/plans/2026-11-21-appearance.md).
function useTheme(prefs, chat, actions, registryVersion) {
  const [loaded, setLoaded] = useState(0)
  const [safe, setSafe] = useState(safeAppearance)
  useEffect(() => onSafeAppearance((on) => {
    setSafe(on)
    if (on) actions.notice?.(t('Safe appearance: the background and your stylesheet are off in this window. Turn them back on in Settings → Appearance.'))
  }), [])
  useEffect(() => watchSafeAppearance(), [])
  useEffect(() => {
    const appearance = readAppearance(prefs?.appearance)
    const themes = themesOf(prefs)
    const id = Object.hasOwn(themes, prefs?.theme) ? prefs.theme : MOMO_DESKTOP_THEME_ID
    const theme = themes[id]
    const style = document.createElement('style')
    style.textContent = themeCss(theme, prefs?.accent) + '\n' + appearanceCss({
      appearance: prefs?.appearance, theme, background: chat?.background, fonts: true, safe,
      pictureUrl: id => pictureUrl(id, call, () => setLoaded(count => count + 1)),
    })
    document.head.append(style)
    const effectiveBackground = safe ? undefined : (chat?.background ?? appearance.background)
    document.body.dataset.btMaterial = (appearance.material === false || Boolean(effectiveBackground)) ? 'off' : 'on'
    document.body.dataset.btTheme = id
    document.body.toggleAttribute('data-bt-bg', Boolean(effectiveBackground))
    if (prefs?.motion) document.body.dataset.btMotion = prefs.motion
    else delete document.body.dataset.btMotion
    document.body.dataset.btEffects = effectsOf(prefs)
    document.body.dataset.btLayout = layoutOf(prefs)
    if (typeof navigator !== 'undefined') {
      const osAgent = navigator.platform || navigator.userAgent || ''
      if (/\bwin/iu.test(osAgent)) document.body.dataset.btOs = 'windows'
      else if (/\bmac/iu.test(osAgent)) document.body.dataset.btOs = 'macos'
    }
    document.body.style.setProperty('--bt-msg-w', String(widthOf(prefs) / 100))
    document.body.style.setProperty('--bt-flat-w', String(flatWidthOf(prefs) / 100))
    return () => {
      delete document.body.dataset.btMaterial
      delete document.body.dataset.btTheme
      document.body.removeAttribute('data-bt-bg')
      delete document.body.dataset.btEffects
      delete document.body.dataset.btLayout
      document.body.style.removeProperty('--bt-msg-w')
      document.body.style.removeProperty('--bt-flat-w')
      style.remove()
    }
  }, [prefs, chat?.background, safe, loaded, registryVersion])
  const mode = readAppearance(prefs?.appearance).mode
  useEffect(() => paintMode(mode), [mode])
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

function ShellOverlayHost({ registry = slots, views }) {
  const entries = useSlotEntries(registry, SHELL_OVERLAY_SLOT)
  if (entries.length === 0) return null
  return h(Fragment, null, entries.map((entry, idx) => h(SlotErrorBoundary, {
    key: entry.id ?? entry.key ?? idx,
    slotName: `${SHELL_OVERLAY_SLOT}:${entry.id ?? idx}`,
    resetKey: entry.id ?? entry.key ?? idx,
  }, h(entry.component, views))))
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
    title: label,
    onClick: onToggle,
  }, h(SidebarIcon)), document.body)
}

export function App() {
  const team = useMemo(createTeam, [])
  useEffect(() => team.start(), [team])
  const { hooks, actions } = team
  const views = { ...hooks, actions }
  const sidebarPref = hooks.useLayout(state => state.pref)
  const sidebarWidth = hooks.useLayout(state => state.width)
  const surfaceMode = hooks.useSurface(state => state.mode)
  const shown = hooks.useShown(id => id)
  const automationSessions = hooks.useSessions(value => value.byId)
  const agentRoster = hooks.useRoster(value => value.agents)
  const shortcutsOpen = hooks.useUi(state => state.shortcuts === true)
  const settingsOpen = hooks.useUi(state => Boolean(state.settings))
  const paletteOpen = hooks.useUi(state => Boolean(state.palette))
  const rightPanel = hooks.useUi(state => state.rightPanel)
  const readOnly = hooks.useRoster(value => Boolean(value.readOnly))
  const rosterReady = hooks.useRoster(value => Boolean(value.ready))
  const registryVersion = hooks.useRegistry(value => value)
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
  const dshBridge = useDshSettingsBridge(slots, {
    readOnly,
    surfaceMode,
    localeVersion,
    onRestoredSession: () => actions.refreshClassicSessions?.(),
    onStartPresetCreator: () => {
      void actions.startPresetCreator({ draft: true }).catch(error => actions.reportError(error, 'plugin-creator'))
    },
  })
  const [viewportWidth, setViewportWidth] = useState(() => (typeof window === 'undefined' ? 1280 : window.innerWidth))
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [agentPage, setAgentPage] = useState(null)
  const [workspaceEditor, setWorkspaceEditor] = useState(null)
  const [keptWorkspaceEditor, workspaceLeaving] = useLinger(workspaceEditor, 160)
  const [recoveryTarget, setRecoveryTarget] = useState(() => uiRecovery.takeTarget())
  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const onResize = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  const isNarrow = viewportWidth <= 768
  const inClassicMode = surfaceMode === 'agent'
  useEffect(() => { if (!inClassicMode || readOnly) setWorkspaceEditor(null) }, [inClassicMode, readOnly])
  const page = inClassicMode ? agentPage : null
  const classicHidden = inClassicMode && !isNarrow && sidebarPref === 'hidden'
  const effectiveSideW = isNarrow
    ? Math.min(sidebarWidth, Math.max(264, Math.round(viewportWidth * 0.84)))
    : Math.min(sidebarWidth, Math.max(264, viewportWidth - 420))
  useEffect(() => { setDrawerOpen(false); setAgentPage(null) }, [shown, surfaceMode])
  useEffect(() => {
    if (!rosterReady || !recoveryTarget) return
    setRecoveryTarget(null)
    if (recoveryTarget === 'agent:automations' && inClassicMode) setAgentPage({ id: 'automations' })
    else if (recoveryTarget.startsWith('settings.section:')) actions.openSettings(recoveryTarget.slice('settings.section:'.length))
  }, [rosterReady, recoveryTarget, inClassicMode, actions])
  useEffect(() => { if (!isNarrow) setDrawerOpen(false) }, [isNarrow])
  useEscape(() => setDrawerOpen(false), drawerOpen)
  const teamSidebarActions = useMemo(() => ({
    ...actions,
    toggleSidebar: undefined,
    setSidebarPref: (pref) => {
      if (isNarrow) setDrawerOpen(pref === 'open')
      else actions.setSidebarPref(pref)
    },
    setSidebarWidth: (width) => actions.setSidebarWidth(width),
    setLeftDrawer: (next) => {
      if (isNarrow) setDrawerOpen(Boolean(next))
      else actions.setLeftDrawer(Boolean(next))
    },
    toggleLeftHidden: () => {
      if (isNarrow) setDrawerOpen(open => !open)
      else actions.toggleLeftHidden()
    },
    openSettings: (...args) => { setDrawerOpen(false); return actions.openSettings(...args) },
    openNewChat: (...args) => { setDrawerOpen(false); return actions.openNewChat(...args) },
    openPalette: (...args) => { setDrawerOpen(false); return actions.openPalette(...args) },
  }), [actions, isNarrow])
  const classicSidebarActions = useMemo(() => ({
    ...actions,
    toggleSidebar: () => {
      if (isNarrow) setDrawerOpen(false)
      else actions.toggleLeftHidden()
    },
    openAgentSession: (...args) => { setDrawerOpen(false); setAgentPage(null); return actions.openAgentSession(...args) },
    newAgentSession: (...args) => { setDrawerOpen(false); setAgentPage(null); return actions.newAgentSession(...args) },
    addAgent: (...args) => { setDrawerOpen(false); setAgentPage(null); return actions.addAgent(...args) },
    openAgentWorkspace: onAdded => setWorkspaceEditor({ onAdded }),
    addAgentWorkspace: async (path) => {
      const result = await actions.addAgentWorkspace(path)
      if (result) { setDrawerOpen(false); setAgentPage(null) }
      return result
    },
    openAgentPage: (id, subTarget) => {
      setDrawerOpen(false)
      actions.closePanel()
      if (id === 'plugins') return actions.openSettings('plugins', subTarget ? `dsh:${subTarget}` : undefined)
      setAgentPage(previous => ({ id, subTarget, navigationKey: (previous?.navigationKey ?? 0) + 1 }))
    },
  }), [actions, isNarrow])
  const useTeamUi = useMemo(
    () => makeTeamUiHook(hooks.useUi, isNarrow, drawerOpen),
    [hooks.useUi, isNarrow, drawerOpen],
  )
  // Bot mode renders `.dsb-frame[data-surface=bot]` as a single column and lets TeamSidebar's
  // portalled `.bt-leftcol` own left offset via `chatRoom.setLeft(pushed)`. Keeping collapsedWidth
  // at 0 on desktop makes `chatRoom.setLeft` the single source of truth for both layout and drag.
  const useOwnFrame = useMemo(() => {
    const snap = isNarrow
      ? { viewport: Math.min(viewportWidth, 680), sidebarWidth: effectiveSideW, collapsedWidth: drawerOpen ? 88 : 0 }
      : { viewport: viewportWidth, sidebarWidth: effectiveSideW, collapsedWidth: 0 }
    return selector => selector(snap)
  }, [isNarrow, viewportWidth, effectiveSideW, drawerOpen])
  const effectivePref = isNarrow
    ? (drawerOpen ? 'open' : 'hidden')
    : (inClassicMode && sidebarPref === 'rail' ? 'open' : sidebarPref)
  const useOwnSidebarPref = useMemo(
    () => selector => selector(effectivePref),
    [effectivePref],
  )
  useEffect(() => {
    const onKeyDown = (event) => {
      const hit = matchGlobalShortcut(event, { settingsOpen })
      if (!hit) return
      event.preventDefault()
      if (workspaceEditor) return
      if (hit === 'shortcuts') {
        if (shortcutsOpen) actions.closeShortcuts()
        else actions.openShortcuts()
        return
      }
      if (shortcutsOpen) actions.closeShortcuts()
      if (hit === 'palette') {
        if (paletteOpen) actions.closePalette()
        else actions.openPalette()
      } else if (hit === 'settings') {
        if (settingsOpen) actions.closeSettings()
        else actions.openSettings()
      } else if (hit === 'new-chat') {
        if (settingsOpen) actions.closeSettings()
        if (surfaceMode === 'agent') {
          void Promise.resolve(actions.createClassicSession?.()).catch(error => actions.reportError?.(error, 'agent-session'))
        } else {
          actions.openNewChat('new')
        }
      } else if (hit === 'sidebar') {
        if (isNarrow) setDrawerOpen(open => !open)
        else actions.toggleSidebar()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [actions, settingsOpen, shortcutsOpen, paletteOpen, surfaceMode, isNarrow, workspaceEditor])
  const prefs = hooks.useRoster(value => value.prefs)
  // The open chat's own background, over the team's.
  const chat = hooks.useRoster(value => (shown ? value.byId?.[shown] ?? value.roomsById?.[shown] : undefined))
  const shownAgent = hooks.useRoster((value) => {
    if (!shown || value.byId?.[shown] || value.roomsById?.[shown]) return undefined
    const agentId = value.agentOf?.[shown]
    return agentId ? value.agentsById?.[agentId] : undefined
  })
  useTheme(prefs, chat, actions, registryVersion)
  const closeOverlays = (error) => {
    actions.closeSettings()
    actions.closeMemory()
    actions.closeMenu()
    actions.closePanel()
    actions.closePalette()
    actions.closeVoice()
    actions.closeShortcuts()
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
  const workspace = useMemo(() => ({
    tabs: workspaceTabs,
    active: rightPanel?.tab ?? null,
    onSelect: tabId => actions.setRightPanelTab(tabId),
    onCloseTab: tabId => actions.closeWorkspaceTab(tabId),
    render: (_activeTabId, visible) => h(Contain, { onError: closeWorkspace },
      h(WorkspacePaneBody, {
        sessionId: shown,
        panel: rightPanel,
        team,
        registry: slots,
        readOnly,
        visible,
        onOpenAgentPlugins: () => classicSidebarActions.openAgentPage('plugins'),
      })),
  }), [workspaceTabs, rightPanel, actions, closeWorkspace, shown, team, readOnly, classicSidebarActions])
  // Key the conversation by stable Bot/room id so segment rollovers preserve unsent drafts.
  const chatKey = chat?.id ?? shown
  return h('div', {
    className: 'dsb-frame',
    style: { '--dsb-side-w': `${effectiveSideW}px` },
    'data-collapsed': classicHidden ? '' : undefined,
    'data-drawer-open': drawerOpen ? '' : undefined,
    'data-surface': surfaceMode,
  },
  drawerOpen ? h('div', { className: 'dsb-drawer-scrim', 'aria-hidden': true, onClick: () => setDrawerOpen(false) }) : null,
  inClassicMode
    ? h(Fragment, null,
      isNarrow ? null : h(ClassicTitleToggle, { hidden: classicHidden, onToggle: () => actions.toggleLeftHidden() }),
      classicHidden
        ? null
        : h('aside', { className: 'dsb-side' },
          h('div', { className: 'dsb-band' }),
          h('div', { className: 'dsb-side-list' },
            h(ClassicSidebar, { ...views, actions: classicSidebarActions, wide: true, page })),
          h('div', { className: 'dsb-side-foot' },
            h('button', {
              type: 'button',
              className: 'dsb-settings',
              'aria-label': t('Settings'),
              title: t('Settings'),
              onClick: () => { setDrawerOpen(false); actions.openSettings() },
            }, h(YouAvatar)),
            h(BotReturn, { ...views, wide: true }))))
    : h(TeamSidebar, {
      ...views,
      showAgents: false,
      useUi: useTeamUi,
      actions: teamSidebarActions,
      useFrame: useOwnFrame,
      useSidebarPref: useOwnSidebarPref,
      wide: effectivePref === 'open',
    }),
  // The unified right panel makes room by giving the shell's `_centerCol` column a right margin.
  h('main', { className: 'dsb-main dsb_centerCol', 'data-classic': shownAgent || page ? '' : undefined },
    h('div', { className: 'dsb-band' }),
    h('button', {
      type: 'button', className: 'dsb-mobile-menu', 'aria-label': t('Expand sidebar'), 'aria-expanded': drawerOpen,
      onClick: () => setDrawerOpen(open => !open),
    }, h(SidebarIcon)),
    page ? h('div', { className: 'dsb-agent-page', key: page.id },
      h(SlotErrorBoundary, { slotName: `agent:${page.id}`, resetKey: page.subTarget ?? page.id },
        h(Suspense, { fallback: h('p', { role: 'status' }, t('Loading…')) },
          page.id === 'automations' ? h(AgentAutomationsPage, {
            call, readOnly, sessionId: shown, subscribe: team.chat.on,
            onStartDraft: actions.startAutomationDraft,
            sessions: (agentRoster?.[0]?.sessions ?? []).map(id => automationSessions[id] ?? { id }),
            onOpenSession: async id => { await actions.refreshClassicSessions(); classicSidebarActions.openAgentSession(id) },
          }) : null))) : shown ? h(Fragment, { key: chatKey },
      h('div', { className: shownAgent ? 'dsb-head dsb-head-classic' : 'dsb-head' },
        shownAgent
          ? h(ClassicHeader, {
            sessionId: shown,
            agent: shownAgent,
            useSessions: hooks.useSessions,
            useSessionStatus: hooks.useSessionStatus,
            useUi: hooks.useUi,
            actions,
            readOnly,
            sidebarWide: isNarrow ? drawerOpen : !classicHidden,
            controls: h('div', { className: 'dsb-classic-controls' },
              h(AgentPermissions, { key: shown, sessionId: shown, actions, feed: team.chat, readOnly }),
              h('button', { type: 'button', className: 'bt-icon-btn dsb-classic-forge',
                'aria-label': t('Change requests and worktrees'), title: t('Change requests and worktrees'),
                onClick: () => actions.setRightPanelTab('forge'),
              }, h(DiffIcon))),
          })
          : h(HeaderPill, { ...views, sessionId: shown, useSession: team.sessionHook(shown) })),
      h(Chat, { key: chatKey, sessionId: shown, team, classic: Boolean(shownAgent) }))
      : (inClassicMode ? h('div', { className: 'dsb-classic-none' }, h(AgentEmptyHero, { actions, readOnly, noSession: true })) : null)),
  h(Contain, { onError: closeOverlays },
    h(Overlays, { ...views, useFrame: useOwnFrame, useSidebarPref: useOwnSidebarPref, workspace, dsh: dshBridge }),
    h(ShortcutsDialog, { open: shortcutsOpen, enterToSend: sendsOnEnter(prefs), onClose: actions.closeShortcuts }),
    h(ShellOverlayHost, { registry: slots, views })),
  keptWorkspaceEditor && inClassicMode && !readOnly ? h(OverlayBoundary, {
    name: 'agent-workspace', active: !workspaceLeaving, actions,
    onDismiss: () => setWorkspaceEditor(null),
  }, h(AgentWorkspaceDialog, {
    actions: classicSidebarActions, leaving: workspaceLeaving, readOnly,
    onClose: () => setWorkspaceEditor(null),
    onAdded: result => { keptWorkspaceEditor.onAdded?.(result); setWorkspaceEditor(null) },
  })) : null,
  h(ErrorToast, views))
}
