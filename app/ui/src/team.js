// The team as the window keeps it: the Bot views' own sources and actions, fed by the
// engine's `state` endpoint and live feed. The views also read a few Session facts that
// DSH keeps for them in the plugin; here the window keeps those as well.
import { createDesktopAccountBridge, publishDesktopAccountState, subscribeDesktopAccountState } from './deepseek-account.js'
export { publishDesktopAccountState, subscribeDesktopAccountState }
import { createSourceHook, useSelect } from './source-hook.js'
import { agentSessionToReuse, singleFlight } from '../../../ds-bot/src/client/agent-new.js'
import { watchAgentTerminals } from '../../../ds-bot/src/client/agent-terminals.js'
import { call } from '../../../ds-bot/src/client/api.js'
import { noticeApprovals } from '../../../ds-bot/src/client/approval-notices.js'
import { watchBotCompletions } from '../../../ds-bot/src/client/bot-completions.js'
import { workPhrase } from '../../../ds-bot/src/client/cells.js'
import { frameLayout } from '../../../ds-bot/src/client/frame-layout.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { inboxCoversChat } from '../../../ds-bot/src/client/inbox-state.js'
import { watchInboxReads } from '../../../ds-bot/src/client/inbox-read-watch.js'
import { messageJumpTarget } from '../../../ds-bot/src/client/message-jump.js'
import { desktopSidebarMetrics } from './agent-layout.js'
import { formatForgeDraft } from './agent-change-requests-api.js'
import { agentDraftKey, hasAgentDraft, seedAgentDraft } from './agent-draft.js'
import { activeAgentExecution, agentConversationId, currentConversationPart, conversationFor } from '../../../ds-bot/src/client/sources.js'
import { requestPreparation } from '../../../ds-bot/src/client/speech.js'
import { createNavigationHistory } from '../../../ds-bot/src/client/session-history.js'
import { SESSION_STORAGE } from '../../../ds-bot/src/client/storage.js'
import { writeMode } from '../../../ds-bot/src/client/surface.js'
import {
  createBrowserController,
  createDraftFiles,
  createFeedController,
  createNavigationActions,
  createSessionStore,
  createSource,
  createTeamPull,
  createTeamStore,
  createUpdateController,
  EMPTY_PENDING,
  ownerOfSession,
  pruneRemovedChatDrafts,
  sectionFoldWrites,
  startComputerBridge,
  assembleTeamActions,
} from '../../../ds-bot/src/client/team-core/index.js'
import { currentPart } from '../../../ds-bot/src/client/text.js'
import { deepEqual } from '../../../ds-bot/src/client/sources.js'
import { registry } from '../../../ds-bot/src/client/themes.js'
import { activityTime, mergeActivityTime } from '../../../ds-bot/src/shared/conversation-order.js'
import { openFeed } from './api.js'
import { FLOW_ID } from './momo-flow.js'
import { SAYHAND_ID } from './sayhand.js'
import { consumeInitialStatePrefetch } from './boot-prefetch.js'
import { uploadAttachment as uploadAttachmentHttp } from './upload.js'
import { pruneFailedSends } from './failed-send-bar.js'
import { MAIN_PANEL_SLOT, slots } from './slots.js'
import {
  canonicalPreviewPath, createWorkspaceHistory, isPreviewTabId, normalizePreviewPosix,
  normalizeRightPanel, previewTabIdFor, syncActivePreviewFields,
} from './workspace-history.js'

// Memory news and connector states change without a notice on the feed.
const CATCH_UP_MS = 15_000
const RECONNECT_NOTICE_MS = 2_000
export const CLASSIC_BROWSER_OWNER = 'classic'

const setChanged = (source, value) => { if (!deepEqual(source.getSnapshot(), value)) source.set(value) }
const visibleAgentSessionIds = agent => [...(agent?.sessions ?? []), ...(agent?.sideSessions ?? []).map(item => item.id)]

export function createTeam({ onPluginsChange } = {}) {
  const store = createTeamStore({
    extraUi: { rightPanel: null, workspaceEditor: null, agentWorkspaceFolds: {}, libraryRequest: null, pluginCenterOpen: false, agentPage: null, sidebarPanelId: null },
    initialViewport: 1280,
  })
  const {
    roster,
    ui,
    activity,
    work,
    computer,
    memoryNews,
    live,
    cards,
    heldCards,
    turnClock,
    botCompletions,
    update,
    surface,
    sidebarPref,
    frame,
    layout,
    questionDrafts,
    partFor,
  } = store

  let restartFeed = () => {}

  // Remember positions in both modes so switching Bot <-> Classic preserves each side.
  let lastTeamSession = null
  let lastAgentSession = null
  let restoreSession = null
  try { restoreSession = globalThis.sessionStorage?.getItem(SESSION_STORAGE.desktopSession) } catch { /* storage unavailable */ }
  let terminalNonceSeq = 0
  const agentNewInFlight = new Map()
  const pendingAgentSessions = new Map()
  const agentSideSessions = new Map()
  const agentSideInFlight = new Map()
  let sideListSeq = 0
  let sideListEpoch = 0
  let classicSeq = 0
  let titleVersion = 0
  const titleVersions = new Map()
  let sessionFlagWrite = Promise.resolve()
  let sessionFlagPending = 0
  let agentReadingView = null
  let enterAgentReadingView = null
  let scheduleAgentReading = () => {}
  const sessionHooks = new Map()
  const draftFilesCtrl = createDraftFiles()

  const noteShown = (id, snap) => {
    if (snap.agentOf?.[id] !== undefined) lastAgentSession = id
    else if (snap.byId?.[id] !== undefined || snap.roomsById?.[id] !== undefined) lastTeamSession = id
  }
  const noteTeamSession = id => { lastTeamSession = id }
  const sessionStore = createSessionStore({
    store,
    workPhrase,
    onNoteLive: (sid, kind, value) => actions.noteLive(sid, kind, value),
    onShow: noteShown,
    onPruneExtra: (keep) => {
      for (const id of [...sessionHooks.keys()]) if (!keep(id)) sessionHooks.delete(id)
      draftFilesCtrl.pruneBySessions(keep)
    },
  })
  const {
    sessions,
    status,
    sent,
    shown,
    userQuestions,
    sessionQueues,
    connection,
    chat,
    editRow,
    setStatus,
    clearShown,
    show,
    mergeSessionQueues,
    setUserQuestions,
    followWork,
    pruneSessions,
  } = sessionStore

  let dshSessionServices = null
  const attachDshSessionServices = (createServices) => {
    if (dshSessionServices) return dshSessionServices
    dshSessionServices = createServices({
      shown, sessions, status, roster,
      loadTeamWorkspace: async () => (await call('folders'))?.team,
    })
    return dshSessionServices
  }

  // Bot browsers need a webview bridge: DSH Desktop's, or the desktop app's of the
  // same shape. Classic mode shares the same browser view plumbing under a dedicated owner key.
  const resolveBrowserOwner = (id) => {
    const snap = roster.getSnapshot()
    const bot = id ? snap.byId?.[id] : undefined
    if (bot) return { ownerId: bot.id, detailsId: id, isClassic: false, toggleId: bot.id }
    if (id === CLASSIC_BROWSER_OWNER || surface.getSnapshot().mode === 'agent') {
      return { ownerId: CLASSIC_BROWSER_OWNER, detailsId: shown.getSnapshot() || CLASSIC_BROWSER_OWNER, isClassic: true, toggleId: CLASSIC_BROWSER_OWNER }
    }
    return null
  }
  const browserCtrl = createBrowserController({
    call,
    shown,
    store,
    resolveOwner: resolveBrowserOwner,
    extraRetainIds: () => [CLASSIC_BROWSER_OWNER],
    yieldBrowser: () => true,
    onClosePanel: () => actions.closePanel(),
    onTabsEmptied: (botId) => {
      const snap = roster.getSnapshot()
      ui.set((state) => {
        if (!state.details || state.view !== 'browser') return state
        const subjectBot = snap.byId?.[state.details]
        if (subjectBot && subjectBot.id !== botId) return state
        if (!subjectBot && botId !== CLASSIC_BROWSER_OWNER) return state
        const hasWorkspace = (state.rightPanel?.tabs?.length ?? 0) > 0
        if (hasWorkspace) return { ...state, view: 'workspace', renaming: false, tab: null }
        const hasSide = Boolean(subjectBot && state.side && (snap.sideChats?.[subjectBot.id] ?? []).some(entry => entry?.id === state.side))
        if (hasSide) return { ...state, view: 'side', renaming: false, tab: null }
        if (subjectBot || snap.roomsById?.[state.details]) return { ...state, view: 'details', renaming: false, tab: null }
        return { ...state, details: null, view: 'details', renaming: false, tab: null, side: null, task: null, panelYield: false, rightPanel: null }
      })
    },
    reconcileUi: (snapshot, on) => {
      // A panel open on a deleted subject or unavailable browser falls back cleanly to
      // workspace (if open), details (if subject still exists), or closes completely.
      ui.set((state) => {
        if (!state.details) return state
        const hasBot = Boolean(snapshot.byId[state.details])
        const hasRoom = Boolean(snapshot.roomsById?.[state.details])
        const hasWorkspace = (state.rightPanel?.tabs?.length ?? 0) > 0
        const isClassicBrowser = !hasBot && !hasRoom && surface.getSnapshot().mode === 'agent'
        if (state.view === 'browser') {
          if (on && (hasBot || isClassicBrowser)) return state
          if (hasWorkspace) return { ...state, view: 'workspace' }
          if (hasBot || hasRoom) return { ...state, view: 'details' }
          return { ...state, details: null, view: 'details', renaming: false, tab: null, side: null, task: null, panelYield: false, rightPanel: null }
        }
        if (!hasBot && !hasRoom && !hasWorkspace) {
          return { ...state, details: null, view: 'details', renaming: false, tab: null, side: null, task: null, panelYield: false, rightPanel: null }
        }
        return state
      })
    },
  })
  const { hasBrowser, browserHolds, browserPages, browserTabs } = browserCtrl

  const updateCtrl = createUpdateController({ call, update })

  const isAgentSessionId = id => Boolean(id && (roster.getSnapshot().agentOf?.[id] !== undefined || pendingAgentSessions.has(id) || agentSideSessions.has(id)))
  const isShownRootAgentSession = id => surface.getSnapshot().mode === 'agent'
    && shown.getSnapshot() === agentConversationId(roster.getSnapshot(), id) && isAgentSessionId(id) && !agentSideSessions.has(id)
  const latestAgentSession = (agentId) => {
    const agent = roster.getSnapshot().agentsById?.[agentId]
    const ids = [...(agent?.sessions ?? [])]
    for (const [id, owner] of pendingAgentSessions) if (owner === agentId && !ids.includes(id)) ids.push(id)
    if (ids.length === 0) return undefined
    const list = sessions.getSnapshot().byId
    return [...ids].sort((a, b) => {
      const diff = activityTime(list[b]?.updatedAt) - activityTime(list[a]?.updatedAt)
      return diff || ids.indexOf(b) - ids.indexOf(a)
    })[0]
  }

  const noteSessionTitle = ({ sessionId, title, seq } = {}) => {
    if (!isAgentSessionId(sessionId) || typeof title !== 'string' || title.trim() === '') return
    const side = agentSideSessions.get(sessionId)
    if (side) {
      if (Number.isInteger(seq) && Number.isInteger(side.titleSeq) && seq <= side.titleSeq) return
      const next = { ...side, title, ...(Number.isInteger(seq) ? { titleSeq: seq } : {}) }
      agentSideSessions.set(sessionId, next)
      ui.set(state => {
        const tabId = `agent-side:${sessionId}`
        return { ...state,
          ...(state.rightPanel?.sideChats?.[tabId] ? { rightPanel: { ...state.rightPanel, sideChats: { ...state.rightPanel.sideChats, [tabId]: next } } } : {}),
          ...(state.agentSideCatalog ? { agentSideCatalog: { ...state.agentSideCatalog, sessions: state.agentSideCatalog.sessions.map(row => row.id === sessionId ? next : row) } } : {}),
        }
      })
    }
    const previous = sessions.getSnapshot().byId[sessionId]
    const ordered = Number.isInteger(seq) && seq >= 0
    if (ordered && Number.isInteger(previous?.titleSeq) && seq <= previous.titleSeq) return
    titleVersions.set(sessionId, ++titleVersion)
    editRow(sessionId, row => ({ ...row, title, displayTitle: title, blank: false,
      ...(ordered ? { titleSeq: seq } : {}) }))
  }
  const refreshClassicSessions = async () => {
    const mySeq = ++classicSeq
    const requestedTitleVersion = titleVersion
    try {
      const res = await call('engine-classic-sessions')
      if (mySeq !== classicSeq) return
      const rows = Array.isArray(res?.sessions) ? res.sessions : []
      const workspaces = Array.isArray(res?.workspaces) ? res.workspaces : []
      sessions.set((list) => {
        const pinnedSessionIds = Array.isArray(res?.pinnedSessionIds) ? res.pinnedSessionIds : (list.pinnedSessionIds ?? [])
        const unreadSessionIds = Array.isArray(res?.unreadSessionIds) ? res.unreadSessionIds : (list.unreadSessionIds ?? [])
        const nextIds = [...list.ids]
        const nextById = { ...list.byId }
        for (const item of rows) {
          if (!isAgentSessionId(item?.id)) continue
          if (!nextIds.includes(item.id)) nextIds.push(item.id)
          const prev = nextById[item.id] ?? { id: item.id }
          // A title committed while this read was pending is newer than its snapshot.
          const titleChanged = (titleVersions.get(item.id) ?? 0) > requestedTitleVersion
          const title = (titleChanged ? prev.title : item.title) || prev.title || prev.displayTitle || ''
          const pinOrder = pinnedSessionIds.indexOf(item.id)
          nextById[item.id] = {
            ...prev,
            id: item.id,
            title,
            displayTitle: title,
            updatedAt: mergeActivityTime(prev.updatedAt, item.updatedAt),
            running: item.running === true,
            blank: titleChanged ? prev.blank === true : item.blank === true && !title,
            workspaceId: item.workspaceId,
            workspaceName: item.workspaceName,
            cwd: item.cwd,
            pinned: pinOrder >= 0,
            pinOrder: pinOrder >= 0 ? pinOrder : undefined,
            unread: unreadSessionIds.includes(item.id),
          }
        }
        return { ...list, ids: nextIds, byId: nextById, workspaces, pinnedSessionIds, unreadSessionIds,
          sessionPinAvailable: res?.sessionPinAvailable === true,
          sessionUnreadAvailable: res?.sessionUnreadAvailable === true,
          sessionReadStates: Array.isArray(res?.sessionReadStates) ? res.sessionReadStates : list.sessionReadStates }
      })
    } catch { /* host without classic metadata leaves existing rows intact */ }
  }

  const writeAgentSessionFlag = (sessionId, endpoint, field, value, reading = {}) => {
    sessionFlagPending += 1
    const write = sessionFlagWrite.catch(() => {}).then(async () => {
      if (roster.getSnapshot().readOnly || !isAgentSessionId(sessionId) || agentSideSessions.has(sessionId)) return
      // Invalidate older metadata reads before and after the write, so their flags
      // cannot overwrite the response that the user just committed.
      classicSeq += 1
      const result = await call(endpoint, { sessionId, [field]: value, ...reading })
      classicSeq += 1
      sessions.set((list) => {
        const pinnedSessionIds = Array.isArray(result?.pinnedSessionIds) ? result.pinnedSessionIds : (list.pinnedSessionIds ?? [])
        const unreadSessionIds = Array.isArray(result?.unreadSessionIds) ? result.unreadSessionIds : (list.unreadSessionIds ?? [])
        const byId = { ...list.byId }
        for (const id of list.ids) {
          const row = byId[id]
          if (!row || !isAgentSessionId(id)) continue
          const pinOrder = pinnedSessionIds.indexOf(id)
          byId[id] = { ...row, pinned: pinOrder >= 0, pinOrder: pinOrder >= 0 ? pinOrder : undefined, unread: unreadSessionIds.includes(id) }
        }
        const sessionReadStates = Array.isArray(result?.sessionReadStates) ? result.sessionReadStates : list.sessionReadStates
        return { ...list, pinnedSessionIds, unreadSessionIds, byId, sessionReadStates }
      })
      void refreshClassicSessions()
      return result
    }).finally(() => {
      sessionFlagPending -= 1
      scheduleAgentReading()
    })
    sessionFlagWrite = write
    return write
  }

  const foldWrites = sectionFoldWrites()
  const workflowScope = sessionId => {
    const row = sessions.getSnapshot().byId[sessionId]
    return JSON.stringify([row?.workspaceId, row?.cwd])
  }
  const pullCall = (endpoint, payload, signal) => {
    if (endpoint === 'state' && payload?.since === -1 && signal === undefined) {
      const prefetched = consumeInitialStatePrefetch(payload?.locale)
      if (prefetched !== null) return prefetched
    }
    return call(endpoint, payload, signal)
  }
  const onHydrated = (indexed) => {
    if ((indexed.agents ?? []).some(agent => (agent.sessions?.length ?? 0) > 0)) void refreshClassicSessions()
  }
  const initialLandingSession = (indexed, remembered = null) => {
    if (remembered && indexed.agentOf?.[remembered] !== undefined) return remembered
    const firstAgent = indexed.agents?.[0]
    return firstAgent ? (latestAgentSession(firstAgent.id) ?? firstAgent.sessions?.[0]) : undefined
  }
  const { pull: pullTeam, reset: resetPull } = createTeamPull({
    call: pullCall,
    store,
    foldWrites,
    onLiveValue: (value) => {
      if (surface.getSnapshot().mode === 'agent') void refreshClassicSessions()
      if (value.userQuestions !== undefined) setUserQuestions(value.userQuestions)
      if (value.sessionQueues !== undefined) mergeSessionQueues(value.sessionQueues)
      if (value.browserHolds !== undefined) setChanged(browserHolds, value.browserHolds)
    },
    onChatsRemoved: (gone) => {
      pruneRemovedChatDrafts(gone, questionDrafts)
    },
    onHydrated: (indexed, previous) => {
      onHydrated(indexed)
      for (const agent of previous.agents ?? []) {
        const current = indexed.agentsById?.[agent.id]
        if (current === agent) continue
        const remaining = new Set(visibleAgentSessionIds(current))
        forgetAgentSessions(agent.id, visibleAgentSessionIds(agent).filter(id => !remaining.has(id)))
      }
      // Follow a Bot or group chat onto its new segment when context rolls over or moves to background.
      // On first load in Bot mode, land on the chosen chat in the same tick as `roster.set` so the
      // team window paints the chat immediately instead of sitting 400 ms on a blank main area.
      const open = shown.getSnapshot()
      const remembered = restoreSession
      restoreSession = null
      if (open) {
        const target = indexed.byId[open] ?? indexed.roomsById[open]
        const nextPart = indexed.byId[open] ? currentConversationPart(indexed, open) : target ? currentPart(target) : open
        if (nextPart && nextPart !== open) show(nextPart)
      } else if (surface.getSnapshot().mode === 'agent') {
        const latest = initialLandingSession(indexed, remembered)
        if (latest) show(latest)
      } else {
        const target = conversationFor(indexed, remembered)?.sessionId ?? ownerOfSession(indexed, remembered)?.id
          ?? indexed.mainBotId ?? indexed.bots?.[0]?.id
        if (target) show(partFor(target))
      }
      pruneSessions({ ...indexed, agentOf: { ...indexed.agentOf, ...Object.fromEntries([...agentSideSessions].map(([id, side]) => [id, side.agentId])) } })
    },
  })
  const pull = async () => {
    const result = await pullTeam()
    void dshSessionServices?.refreshWorkspaces()
    return result
  }
  const after = promise => promise.then(async (value) => { await pull().catch(() => {}); return value })

  function forgetAgentSessions(agentId, ids) {
    if (ids.length === 0) return
    sideListEpoch += 1
    const gone = new Set(ids)
    for (const id of gone) {
      pendingAgentSessions.delete(id)
      if (agentSideSessions.delete(id)) {
        const tabId = `agent-side:${id}`
        if (ui.getSnapshot().rightPanel?.tabs?.includes(tabId)) actions.closeWorkspaceTab(tabId)
      }
    }
    ui.set(state => {
      const catalog = state.agentSideCatalog
      if (!catalog) return state
      if (gone.has(catalog.rootSessionId)) return { ...state, agentSideCatalog: null }
      const remaining = catalog.sessions.filter(item => !gone.has(item.id))
      return remaining.length === catalog.sessions.length ? state
        : { ...state, agentSideCatalog: { ...catalog, sessions: remaining } }
    })
    const keys = [...gone, ...[...gone].map(agentDraftKey)]
    pruneRemovedChatDrafts(keys, questionDrafts)
    pruneFailedSends(keys)
    if (gone.has(lastAgentSession)) lastAgentSession = null
    if (gone.has(shown.getSnapshot())) {
      const snap = roster.getSnapshot()
      const next = latestAgentSession(agentId)
      if (next !== undefined && !gone.has(next)) actions.openAgentSession(next)
      else if (surface.getSnapshot().mode === 'agent') clearShown()
      else if (snap.mainBotId) actions.openSession(snap.mainBotId)
      else clearShown()
    }
  }

  // Reactive desktop frame and effective sidebar preference: single source of truth shared by
  // TeamSidebar, Overlays, HeaderPill, ShellOverlayHost, and panelFolded without re-rendering <App>
  // on continuous window resize.
  const readViewport = () => (typeof window === 'undefined' || !Number.isFinite(window.innerWidth) ? 1280 : window.innerWidth)
  const computeDesktopFrame = () => {
    const vw = readViewport()
    const isNarrow = vw <= 768
    const sidebarWidth = layout.getSnapshot().width
    const drawerOpen = ui.getSnapshot().leftDrawer === true
    const effectiveSideW = isNarrow
      ? Math.min(sidebarWidth, Math.max(264, Math.round(vw * 0.84)))
      : Math.min(sidebarWidth, Math.max(264, vw - 420))
    return isNarrow
      ? { viewport: Math.min(vw, 680), sidebarWidth: effectiveSideW, collapsedWidth: drawerOpen ? 88 : 0, collapsed: !drawerOpen }
      : { viewport: vw, sidebarWidth: effectiveSideW, collapsedWidth: 0, collapsed: false }
  }
  const computeEffectiveSidebarPref = () => {
    const vw = readViewport()
    const isNarrow = vw <= 768
    const drawerOpen = ui.getSnapshot().leftDrawer === true
    const pref = sidebarPref.getSnapshot()
    if (isNarrow) return drawerOpen ? 'open' : 'hidden'
    return surface.getSnapshot().mode === 'agent' && pref === 'rail' ? 'open' : pref
  }
  frame.set(computeDesktopFrame())
  const effectiveSidebarPref = createSource(computeEffectiveSidebarPref())
  const syncViewportState = () => {
    const nextFrame = computeDesktopFrame()
    const curFrame = frame.getSnapshot()
    if (
      curFrame.viewport !== nextFrame.viewport
      || curFrame.sidebarWidth !== nextFrame.sidebarWidth
      || curFrame.collapsedWidth !== nextFrame.collapsedWidth
      || curFrame.collapsed !== nextFrame.collapsed
    ) {
      frame.set(nextFrame)
    }
    const nextPref = computeEffectiveSidebarPref()
    if (effectiveSidebarPref.getSnapshot() !== nextPref) effectiveSidebarPref.set(nextPref)
  }
  let resizeRefs = 0
  let resizeRaf = 0
  const onWindowResize = () => {
    if (typeof requestAnimationFrame === 'function') {
      if (resizeRaf) return
      resizeRaf = requestAnimationFrame(() => { resizeRaf = 0; syncViewportState() })
    } else {
      syncViewportState()
    }
  }
  const retainResizeListener = () => {
    if (resizeRefs === 0) {
      syncViewportState()
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('resize', onWindowResize)
      }
    }
    resizeRefs += 1
    let released = false
    return () => {
      if (released) return
      released = true
      resizeRefs -= 1
      if (resizeRefs === 0) {
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('resize', onWindowResize)
        }
        if (resizeRaf && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(resizeRaf)
          resizeRaf = 0
        }
      }
    }
  }
  const withResizeTracking = source => ({
    getSnapshot: () => source.getSnapshot(),
    subscribe: (listener) => {
      const release = retainResizeListener()
      const off = source.subscribe(listener)
      return () => { off(); release() }
    },
  })
  layout.subscribe(syncViewportState)
  sidebarPref.subscribe(syncViewportState)
  surface.subscribe(syncViewportState)
  ui.subscribe(syncViewportState)

  const currentFrameMetrics = () => {
    const state = ui.getSnapshot()
    const rawViewport = typeof window === 'undefined' ? 1280 : window.innerWidth
    const isNarrow = rawViewport <= 768
    const lay = layout.getSnapshot()
    const pref = isNarrow ? (state.leftDrawer ? 'open' : 'hidden') : lay.pref
    return { ...desktopSidebarMetrics(lay.width, rawViewport, surface.getSnapshot().mode === 'agent'), pref }
  }

  const panelFolded = (view) => {
    const state = ui.getSnapshot()
    const metrics = currentFrameMetrics()
    return frameLayout({
      viewport: metrics.viewport,
      sidebarWidth: metrics.sidebarWidth,
      pref: metrics.pref,
      drawer: state.leftDrawer === true,
      panel: { view: view ?? state.view, yielded: state.panelYield === true },
    }).panel === 'folded'
  }

  // The panel's yield flag and the drawer's flag follow the frame: opening a panel
  // that does not fit yields the column to the rail; a panel that fits again, or is
  // closed, and a drawer that no longer applies drop their flags.
  const installFrameSync = () => {
    let lastDetails = ui.getSnapshot().details
    const sync = () => {
      const s = ui.getSnapshot()
      const metrics = currentFrameMetrics()
      const opened = s.details !== null && lastDetails === null
      lastDetails = s.details
      const computed = frameLayout({
        viewport: metrics.viewport,
        sidebarWidth: metrics.sidebarWidth,
        pref: metrics.pref,
        drawer: s.leftDrawer === true,
        panel: s.details === null ? null : { view: s.view, yielded: false },
      })
      if (s.details === null) {
        if (s.panelYield) actions.setPanelYield(false)
      } else if (!s.panelYield && opened && computed.panel === 'folded') actions.setPanelYield(true)
      else if (s.panelYield && computed.panel === 'shown') actions.setPanelYield(false)
      if (s.leftDrawer === true && computed.left !== 'drawer') actions.setLeftDrawer(false)
    }
    const offs = [ui.subscribe(sync), layout.subscribe(sync), sidebarPref.subscribe(sync), surface.subscribe(sync)]
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', sync)
      offs.push(() => window.removeEventListener('resize', sync))
    }
    return () => { for (const off of offs) off() }
  }
  const nav = createNavigationActions({
    call,
    after,
    pull,
    store,
    onRetry: target => actions.openSession(target),
    onRecovered: target => actions.openSession(target),
    onMissingAfterRecover: () => ui.set(state => (state.pendingOpen === null ? state : { ...state, pendingOpen: null })),
    onLand: target => show(target),
    reportError: (error, where) => actions.reportError?.(error, where),
  })
  const accountBridge = createDesktopAccountBridge({
    call,
    after,
    work,
    refreshModels: () => pull().catch(() => {}),
  })
  const getSessionFacts = id => {
    const row = sessions.getSnapshot().byId[id]
    return {
      shown: shown.getSnapshot() === id,
      running: row?.running === true || status.getSnapshot().get(id)?.running === true,
      pending: Boolean(sent.getSnapshot()[id]?.length),
      hasContent: row?.blank === false || Boolean(row?.projectionValues?.turnOutline?.length),
      draft: Boolean(ui.getSnapshot().quote?.sessionId === id),
    }
  }
  const speechCall = (endpoint, payload, signal) => call(endpoint, payload, signal).then(
    value => ({ ok: true, value }),
    error => ({ ok: false, error: { code: error?.code ?? 'speech/error', message: error?.message ?? String(error) } }),
  )
  const speechClient = {
    catalog: () => speechCall('speech-catalog', {}),
    configure: patch => speechCall('speech-configure', patch ?? {}),
    prepare: (providerId, options) => speechCall('speech-prepare', { providerId, ...(options === undefined ? {} : { options }) }),
    cancelPreparation: providerId => speechCall('speech-cancel', { providerId }),
    transcribe: (request, signal) => speechCall('speech-transcribe', request ?? {}, signal),
  }

  const CLOSED_PANEL = { details: null, view: 'details', renaming: false, tab: null, side: null, task: null, panelYield: false, rightPanel: null }
  const { saveSessionWorkspace, switchWorkspaceForSession } = createWorkspaceHistory(roster)
  const openWorkspaceTab = (tabId, updateFn, fallbackSubject = null) => {
    if (typeof tabId !== 'string' || tabId === '') return
    const snap = roster.getSnapshot()
    const fallbackId = shown.getSnapshot() ?? fallbackSubject ?? snap.mainBotId ?? snap.bots?.[0]?.id ?? null
    ui.set((state) => {
      const closed = state.details === null ? store.closedPanel(fallbackId) ?? {} : null
      const prev = normalizeRightPanel(state.rightPanel ?? closed?.rightPanel)
      const isNewTab = !prev.tabs.includes(tabId)
      const nextTabs = isNewTab ? [...prev.tabs, tabId] : prev.tabs
      const base = { ...prev, tabs: nextTabs, tab: tabId }
      const nextPanel = typeof updateFn === 'function' ? updateFn(base) : base
      const fromCollapsed = state.details === null
        || (state.view === 'workspace' && prev.collapsedPreviewTabs.includes(prev.tab))
      const inheritsCollapse = isNewTab && isPreviewTabId(tabId) && fromCollapsed
      const collapsedPreviewTabs = nextPanel.tabs.filter(id => prev.collapsedPreviewTabs.includes(id) || (inheritsCollapse && id === tabId))
      const details = state.details ?? fallbackId
      // Opened over a closed panel: closing it closes the panel again, and the tabs the
      // panel held stay for the next time it opens, on the page it was left on.
      // Once another workspace tab (e.g. Files/Terminal) clears `prev.peek`, opening a new
      // preview must not re-arm `peek` and collapse the panel while that tab is still open.
      const peek = isPreviewTabId(tabId)
        && ((state.details === null && isNewTab) || prev.peek === tabId || (prev.peek !== null && inheritsCollapse))
        ? tabId
        : null
      const peekFrom = peek && closed
        ? { view: closed.view, side: closed.side, worker: closed.worker, fileTab: closed.fileTab, tab: closed.rightPanel?.tab }
        : ((peek || collapsedPreviewTabs.length > 0) ? prev.peekFrom : null)
      const nextRightPanel = {
        ...nextPanel, collapsedPreviewTabs, peek, peekFrom,
        // Closing it goes back to the Worker Session it was opened from.
        ...(state.view === 'worker' ? { openedFrom: { ...prev.openedFrom, [tabId]: state.worker } } : {}),
      }
      saveSessionWorkspace(shown.getSnapshot() ?? fallbackSubject, nextRightPanel)
      return {
        ...state,
        inbox: false,
        inboxTarget: null,
        details,
        view: 'workspace',
        renaming: false,
        tab: null,
        panelYield: true,
        rightPanel: nextRightPanel,
      }
    })
  }

  const openSession = (id, message, { keepPluginCenter = false } = {}) => {
    if (agentSideSessions.has(id)) { actions.openAgentSideChat(id); return }
    if (isAgentSessionId(id)) {
      const logicalId = agentConversationId(roster.getSnapshot(), id)
      const targetId = message?.sourceSessionId ?? id
      const jump = messageJumpTarget(targetId, message)
      actions.openAgentSession(logicalId, { keepPluginCenter, executionId: (jump || id !== logicalId) ? targetId : null, jump })
      return
    }
    nav.bumpNavSeq()
    if (surface.getSnapshot().mode === 'agent') {
      writeMode('bot')
      surface.set({ mode: 'bot' })
    }
    lastTeamSession = id
    const prevShown = shown.getSnapshot()
    const next = partFor(id)
    const switched = next !== prevShown
    const fromInbox = ui.getSnapshot().inbox === true
    show(next)
    ui.set((state) => {
      const messageJump = next === id ? messageJumpTarget(id, message) : null
      const dropOverlay = Boolean(state.newChat || state.exchange || state.menu || state.palette || state.groupSearch || state.groupActivity || state.shortcuts || state.inbox || state.inboxTarget || state.pendingOpen)
      const rp = switched ? switchWorkspaceForSession(prevShown, next, state.rightPanel, Boolean(state.details)) : state.rightPanel
      const foldWorkspace = switched && state.view === 'workspace' && rp === null
      const pluginCenterOpen = keepPluginCenter && state.pluginCenterOpen
      if (!dropOverlay && rp === state.rightPanel && !foldWorkspace && !messageJump && !state.messageJump && !state.agentSubagentConversation && !state.libraryRequest && !state.agentPage && !state.sidebarPanelId && pluginCenterOpen === state.pluginCenterOpen) return state
      return {
        ...state,
        libraryRequest: null,
        agentPage: null,
        sidebarPanelId: null,
        pluginCenterOpen,
        messageJump,
        agentSubagentConversation: null,
        ...(dropOverlay ? { newChat: null, exchange: null, menu: null, palette: null, groupSearch: null, groupActivity: null, shortcuts: false, inbox: false, inboxTarget: fromInbox ? next : null, pendingOpen: null } : {}),
        ...(foldWorkspace ? { view: 'details' } : {}),
        rightPanel: rp,
      }
    })
    navigationHistory.syncNow()
  }
  const agent = {
    addAgent: async (options = {}) => {
      actions.closeLibrary()
      actions.closePluginCenter()
      const agentPreset = typeof options?.agentPreset === 'string' && options.agentPreset.trim() !== '' ? options.agentPreset.trim() : undefined
      return singleFlight(agentNewInFlight, JSON.stringify([null, agentPreset, options.workspaceId, options.draftText]), async () => {
        const agent = await call('add-agent', { ...(agentPreset ? { agentPreset } : {}),
          ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}) })
        const id = agent?.sessions?.[0]
        if (id) seedAgentDraft(id, options.draftText)
        await pull().catch(() => {})
        if (id) editRow(id, row => ({ ...row, id, updatedAt: Date.now(), blank: true,
          ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}) }))
        await refreshClassicSessions()
        if (id) actions.openAgentSession(id)
        return agent
      })
    },
    openAgent: (agentId) => {
      const agent = roster.getSnapshot().agentsById?.[agentId]
      if (agent === undefined) return undefined
      const latest = latestAgentSession(agentId)
      if (latest === undefined) return actions.newAgentSession(agentId)
      actions.openAgentSession(latest)
      return latest
    },
    newAgentSession: async (agentId, options = {}) => {
      const agent = roster.getSnapshot().agentsById?.[agentId]
      if (agent === undefined) return undefined
      actions.closeLibrary()
      actions.closePluginCenter()
      const agentPreset = typeof options?.agentPreset === 'string' && options.agentPreset.trim() !== '' ? options.agentPreset.trim() : undefined
      const latest = latestAgentSession(agentId)
      const byId = sessions.getSnapshot().byId
      const workspaceId = options.workspaceId ?? byId[shown.getSnapshot()]?.workspaceId ?? byId[latest]?.workspaceId
      const workDir = typeof options.workDir === 'string' ? options.workDir : undefined
      const flightKey = JSON.stringify([agentId, agentPreset, workspaceId, workDir, options.draftText])
      return singleFlight(agentNewInFlight, flightKey, async () => {
        if (!agentPreset && workDir === undefined && !options.draftText) {
          const list = sessions.getSnapshot()
          // A successful create can precede the roster update that lists its owner.
          const pending = [...pendingAgentSessions].filter(([, owner]) => owner === agentId).map(([id]) => id).reverse()
          const owned = [...agent.sessions].sort((a, b) => (list.byId[b]?.updatedAt ?? 0) - (list.byId[a]?.updatedAt ?? 0))
          const reuse = [shown.getSnapshot(), ...pending, ...owned].find(id => (agent.sessions.includes(id) || pendingAgentSessions.get(id) === agentId)
            && agentSessionToReuse(list, id, undefined, getSessionFacts(id)) !== undefined
            && list.byId[id]?.workspaceId === workspaceId
            && !list.byId[id]?.running && !status.getSnapshot().get(id)?.running
            && !(sent.getSnapshot()[id]?.length) && !(list.byId[id]?.projectionValues?.turnOutline?.length)
            && !hasAgentDraft(id))
          if (reuse !== undefined) {
            actions.openAgentSession(reuse)
            return reuse
          }
        }
        const { sessionId } = await call('agent-session', {
          agentId,
          ...(workDir !== undefined ? { workDir } : workspaceId ? { workspaceId } : {}),
          ...(agentPreset ? { agentPreset } : {}),
        })
        pendingAgentSessions.set(sessionId, agentId)
        seedAgentDraft(sessionId, options.draftText)
        await pull().catch(() => {})
        editRow(sessionId, row => ({ ...row, id: sessionId, updatedAt: Date.now(), blank: row.blank ?? true,
          ...(workspaceId && workDir === undefined && !row.workspaceId ? { workspaceId } : {}) }))
        actions.openAgentSession(sessionId)
        void refreshClassicSessions()
        return sessionId
      })
    },
    archiveAgentSession: async (agentId, sessionId) => {
      await after(call('agent-archive', { agentId, sessionId }))
      pendingAgentSessions.delete(sessionId)
      const keys = [sessionId, agentDraftKey(sessionId)]
      pruneRemovedChatDrafts(keys, questionDrafts)
      pruneFailedSends(keys)
      if (lastAgentSession === sessionId) lastAgentSession = null
      if (shown.getSnapshot() === sessionId) {
        const snap = roster.getSnapshot()
        const rest = snap.agentsById?.[agentId]?.sessions ?? []
        if (rest.length > 0) actions.openAgent(agentId)
        else if (surface.getSnapshot().mode === 'agent') clearShown()
        else if (snap.mainBotId) actions.openSession(snap.mainBotId)
        else clearShown()
      }
      void refreshClassicSessions()
    },
    deleteAgentSession: async (agentId, sessionId) => {
      try {
        const result = await after(call('agent-delete', { agentId, sessionId }))
        forgetAgentSessions(agentId, result.deletedSessionIds)
      } catch (error) {
        // Harness can delete some descendants before the requested Session
        // fails. Remove only the rows the refreshed roster confirms are gone.
        await pull().catch(() => {})
        throw error
      } finally {
        void refreshClassicSessions()
      }
    },
    renameAgentSession: async (agentId, sessionId, title) => {
      await after(call('agent-rename', { agentId, sessionId, title }))
      const clean = String(title ?? '').trim()
      noteSessionTitle({ sessionId, title: clean })
      void refreshClassicSessions()
    },
    forkSession: async (sessionId, options = {}) => {
      if (!sessionId) return undefined
      if (options.atSeq === undefined) sessionId = activeAgentExecution(roster.getSnapshot(), sessionId)
      const res = await after(call('session-fork', {
        sessionId,
        ...(Number.isSafeInteger(options?.atSeq) && options.atSeq >= 0 ? { atSeq: options.atSeq } : {}),
        ...(options?.settledAtReply === true ? { settledAtReply: true } : {}),
      }))
      const forkedId = res?.sessionId
      if (typeof forkedId === 'string' && forkedId !== '') {
        if (typeof res.agentId === 'string' && !isAgentSessionId(forkedId)) pendingAgentSessions.set(forkedId, res.agentId)
        editRow(forkedId, row => ({ ...row, id: forkedId, updatedAt: Date.now(), blank: false }))
        noteSessionTitle({ sessionId: forkedId, title: res.title, seq: res.titleSeq })
        actions.openAgentSession(forkedId)
        void refreshClassicSessions()
      }
      return forkedId
    },
    removeAgent: async (agentId) => {
      const owned = [...new Set([
        ...(roster.getSnapshot().agentsById?.[agentId]?.sessions ?? []),
        ...[...pendingAgentSessions].filter(([, owner]) => owner === agentId).map(([id]) => id),
      ])]
      const result = await after(call('remove-agent', { agentId }))
      for (const id of owned) pendingAgentSessions.delete(id)
      if (owned.length > 0) {
        const keys = [...owned, ...owned.map(agentDraftKey)]
        pruneRemovedChatDrafts(keys, questionDrafts)
        pruneFailedSends(keys)
      }
      if (owned.includes(lastAgentSession)) lastAgentSession = null
      const currentShown = shown.getSnapshot()
      if (currentShown !== null && owned.includes(currentShown)) {
        const snap = roster.getSnapshot()
        if (surface.getSnapshot().mode === 'agent') clearShown()
        else if (snap.mainBotId) actions.openSession(snap.mainBotId)
        else clearShown()
      }
      return result
    },
  }
  const classic = {
    isAgentSession: isAgentSessionId,
    latestAgentSession,
    noteShown,
    noteTeamSession,
    onHydrated,
    initialLandingSession,
    refreshClassicSessions,
    agent,
    setSurface: async (mode, { createSession = true } = {}) => {
      const nextMode = mode === 'agent' ? 'agent' : 'bot'
      const prevShown = shown.getSnapshot()
      if (prevShown) {
        if (isAgentSessionId(prevShown)) lastAgentSession = prevShown
        else noteTeamSession(prevShown)
      }
      if ((nextMode === 'agent' && prevShown && !isAgentSessionId(prevShown))
        || (nextMode === 'bot' && prevShown && isAgentSessionId(prevShown))) {
        clearShown()
      }
      ui.set(state => ({
        ...state,
        details: null,
        libraryRequest: null,
        agentPage: null,
        sidebarPanelId: null,
        view: 'details',
        renaming: false,
        tab: null,
        side: null,
        task: null,
        panelYield: false,
        rightPanel: null,
        messageJump: null,
        agentSubagentConversation: null,
        newChat: null,
        inbox: false,
        exchange: null,
        menu: null,
        palette: null,
        groupSearch: null,
        groupActivity: null,
        settings: null,
        releaseNotes: null,
        shortcuts: false,
      }))
      writeMode(nextMode)
      surface.set({ mode: nextMode })
      const snap = roster.getSnapshot()
      const keepPluginCenter = ui.getSnapshot().pluginCenterOpen
      if (nextMode === 'agent') {
        const agent = (snap.agents ?? [])[0]
        if (lastAgentSession && isAgentSessionId(lastAgentSession)) {
          actions.openAgentSession(lastAgentSession, { keepPluginCenter })
          return
        }
        if (agent) {
          const latest = latestAgentSession(agent.id)
          if (latest) { actions.openAgentSession(latest, { keepPluginCenter }); return }
          if (createSession && !snap.readOnly && !keepPluginCenter) {
            try { await actions.newAgentSession(agent.id) } catch (error) { actions.reportError?.(error, 'agent-session') }
          }
          return
        }
        if (createSession && !snap.readOnly && !keepPluginCenter) {
          try { await actions.addAgent() } catch (error) { actions.reportError?.(error, 'agent-session') }
        }
        return
      }
      const targetTeam = lastTeamSession && (snap.byId?.[lastTeamSession] !== undefined || snap.roomsById?.[lastTeamSession] !== undefined)
        ? lastTeamSession
        : (snap.mainBotId ?? snap.bots?.[0]?.id)
      if (targetTeam) actions.openSession(targetTeam, undefined, { keepPluginCenter })
    },
    openAgentSession: (sessionId, { keepPluginCenter = false, executionId = null, jump = null } = {}) => {
      if (!sessionId) return false
      const snap = roster.getSnapshot()
      sessionId = agentConversationId(snap, sessionId)
      if (executionId && (!isAgentSessionId(executionId) || agentConversationId(snap, executionId) !== sessionId)) return false
      if (surface.getSnapshot().mode !== 'agent') {
        const previous = shown.getSnapshot()
        if (previous && !isAgentSessionId(previous)) lastTeamSession = previous
        writeMode('agent')
        surface.set({ mode: 'agent' })
      }
      nav.bumpNavSeq()
      const prevShown = shown.getSnapshot()
      const switched = sessionId !== prevShown
      const fromInbox = ui.getSnapshot().inbox === true
      lastAgentSession = sessionId
      const hasClassicBrowser = Boolean(
        roster.getSnapshot().browser === true
        && hasBrowser
        && (browserTabs.getSnapshot()[CLASSIC_BROWSER_OWNER]?.ids?.length ?? 0) > 0,
      )
      show(sessionId)
      ui.set((state) => {
        const rp = switched ? switchWorkspaceForSession(prevShown, sessionId, state.rightPanel, Boolean(state.details)) : state.rightPanel
        const hasWorkspace = rp !== null && rp.tabs.length > 0
        const keepBrowser = Boolean(state.details && state.view === 'browser' && hasClassicBrowser)
        const keepWorkspace = Boolean(state.details && hasWorkspace)
        const keepPanel = keepBrowser || keepWorkspace
        return {
          ...state,
          libraryRequest: null,
          agentPage: null,
          sidebarPanelId: null,
          pluginCenterOpen: keepPluginCenter && state.pluginCenterOpen,
          ...(keepPanel
            ? {
                details: sessionId,
                view: keepBrowser ? 'browser' : 'workspace',
                renaming: false,
                tab: null,
                side: null,
                task: null,
              }
            : { details: null, view: 'details', renaming: false, tab: null, side: null, task: null, panelYield: false }),
          newChat: null,
          exchange: null,
          menu: null,
          palette: null,
          groupSearch: null,
          groupActivity: null,
          shortcuts: false,
          inbox: false,
            inboxTarget: fromInbox ? sessionId : null,
          pendingOpen: null,
          messageJump: jump,
          agentHistoryView: executionId ? { sessionId, executionId } : null,
          agentSubagentConversation: null,
          rightPanel: keepWorkspace ? rp : null,
        }
      })
      navigationHistory.syncNow()
      return true
    },
  }
  const baseActions = assembleTeamActions({
    call,
    after,
    store,
    foldWrites,
    panelFolded,
    nav,
    updateCtrl,
    browserCtrl,
    clearPanelYieldOnToggle: true,
    host: {
      getSessionFacts,
      agent,
      isAgentSession: isAgentSessionId,
      setSurface: (mode, { options }) => classic.setSurface(mode, options),
      openAgentSession: (id, { options }) => classic.openAgentSession(id, options),
      openTeamSession: ({ id, message }) => openSession(id, message),
      openConversation: (botId, conversationId) => {
        const snap = roster.getSnapshot()
        const conversation = conversationFor(snap, conversationId)
        if (conversation?.botId !== botId) return
        if (conversation.manualUnread) void baseActions.updateConversation(botId, conversation.id, { manualUnread: false }).catch(error => actions.reportError(error, 'conversation'))
        actions.openSession(conversation.sessionId)
      },
      openConversationHit: (hit) => {
        if (hit.agentId && hit.conversationId && hit.sessionId) {
          const opened = actions.openAgentMessageVersion(hit.conversationId, hit.sessionId, {
            anchor: Number.isSafeInteger(hit.seq) ? `event:${hit.seq}` : null,
            role: hit.role,
          })
          if (opened || hit.archived !== true) return opened
          actions.openSessionTrace(hit.sessionId, { seq: hit.seq })
          return true
        } else if (hit.roomId) actions.openSession(hit.roomId)
        else if (hit.botId && hit.conversationId) actions.openConversation(hit.botId, hit.conversationId)
        else if (hit.sessionId) actions.openSession(hit.sessionId)
      },
      openChanges: changes => openWorkspaceTab('changes', prev => ({ ...prev, changes }), changes.sessionId),
      watchStream: (sessionId, listener) => {
        if (!sessionId || typeof listener !== 'function') return () => {}
        // Track accumulated stream text per attemptId so interleaved deltas during a mid-work
        // steer (late chunk from Turn A arriving after Turn B started) never clobber Turn B's buffer.
        const attemptBuffers = new Map()
        const skippedAttempts = new Set()
        const keyOf = id => (id === undefined || id === null ? '__default__' : String(id))
        return chat.on((event, data) => {
          if (!data || data.sessionId !== sessionId) return
          if (event === 'stream') {
            const key = keyOf(data.attemptId)
            if (data.phase === 'start') {
              // On SSE reconnect, host replays phase:'start' + full accumulated text for an
              // in-flight attempt; reset that attempt's local accumulator for the replayed
              // snapshot but suppress the duplicate 'start' so Live does not reset its splitter.
              const isReplay = attemptBuffers.has(key)
              attemptBuffers.set(key, '')
              if (attemptBuffers.size > 16) {
                const oldest = attemptBuffers.keys().next().value
                if (oldest !== undefined && oldest !== key) attemptBuffers.delete(oldest)
              }
              skippedAttempts.delete(key)
              if (!isReplay) {
                listener('stream', {
                  sessionId,
                  attemptId: data.attemptId,
                  phase: 'start',
                  ...(Number.isInteger(data.turn) ? { turn: data.turn } : {}),
                  ...(Number.isInteger(data.step) ? { step: data.step } : {}),
                })
              }
              return
            }
            if (data.phase === 'end') {
              if (skippedAttempts.delete(key)) return
              if (!attemptBuffers.has(key)) return
              attemptBuffers.delete(key)
              listener('stream', {
                sessionId,
                attemptId: data.attemptId,
                phase: 'end',
                ...(Number.isInteger(data.turn) ? { turn: data.turn } : {}),
                ...(Number.isInteger(data.step) ? { step: data.step } : {}),
              })
              return
            }
            if (typeof data.text === 'string' && data.text !== '') {
              // If Live subscribed mid-stream (after phase:'start'), skip this in-flight
              // attempt's partial deltas so Live speaks the complete settled message once.
              if (!attemptBuffers.has(key)) {
                skippedAttempts.add(key)
                return
              }
              const next = attemptBuffers.get(key) + data.text
              attemptBuffers.set(key, next)
              listener('stream', { ...data, text: next, cumulative: true })
            }
            return
          }
          if (event === 'message') {
            listener('message', data)
          }
        })
      },
      workflowScope,
      watchWorkflowScope: (sessionId, listener) => {
        let previous = workflowScope(sessionId)
        return sessions.subscribe(() => {
          const next = workflowScope(sessionId)
          if (next === previous) return
          previous = next
          listener()
        })
      },
      closingReply: (sessionId, turn) => sessionStore.closingReply(sessionId, turn),
      turnFacts: sessionId => sessionStore.turnFacts(sessionId),
      watchTurns: (sessionId, listener) => sessionStore.watchTurns(sessionId, listener),
      speech: () => (roster.getSnapshot().speech === true ? speechClient : undefined),
      voiceSetup: (providerId) => (roster.getSnapshot().speech === true && providerId !== undefined
        ? { prepare: () => requestPreparation(speechClient, providerId) }
        : null),
      watchAgentTerminals: sessionId => watchAgentTerminals(slots, sessionId, error => actions.reportError?.(error, 'right-sidebar')),
      canReferenceChat: () => true,
      referenceChat: (sessionId, insertion) => chat.emit('reference-chat', { sessionId, insertion }),
      canOpenFiles: () => true,
      canOpenTerminal: () => !roster.getSnapshot().readOnly,
      canOpenRightStart: () => true,
      openRightStart: () => openWorkspaceTab('start'),
      newTerminal: () => openWorkspaceTab('terminal', prev => ({ ...prev, terminalNonce: ++terminalNonceSeq })),
      selectPanel: (id) => {
        if (typeof id !== 'string' || id === '') return
        if (id === 'files' || id === 'terminal' || id === 'preview' || id === 'changes') {
          actions.closeLibrary()
          actions.closePluginCenter()
          openWorkspaceTab(id)
          return
        }
        if (
          id === 'overview' || id === 'account' || id === 'general' || id === 'shortcuts' || id === 'appearance'
          || id === 'models' || id === 'local-agents' || id === 'bot-models' || id === 'deepseek-services'
          || id === 'bots' || id === 'groups' || id === 'schedules'
          || id === 'connectors' || id === 'im' || id === 'phone' || id === 'api'
          || id === 'computer' || id === 'browser' || id === 'web-search' || id === 'capabilities' || id === 'secrets'
          || id === 'plugins' || id === 'usage' || id === 'about' || id === 'privacy' || id === 'feedback'
        ) {
          actions.openSettings(id)
          return
        }
        actions.openSettings('overview')
      },
      // The full-pane overlays sit above the conversation, so opening one dismisses them.
      // Switching conversations also clears any preview/diff belonging to the previous workspace.
      afterPluginsChange: onPluginsChange,
      account: accountBridge,
      drafts: draftFilesCtrl,
    },
  })
  // MoMo keeps its page and workspace navigation alongside the shared team actions.
  const actions = {
    ...baseActions,
    openSession,
    deleteAgentSession: agent.deleteAgentSession,
    folders: async () => {
      const result = await baseActions.folders()
      return typeof globalThis.dsBotApp?.pickWorkspaceFolder === 'function' ? { ...result, picker: 'native' } : result
    },
    folderPick: () => (typeof globalThis.dsBotApp?.pickWorkspaceFolder === 'function'
      ? globalThis.dsBotApp.pickWorkspaceFolder()
      : baseActions.folderPick()),
    libraryFolderPick: () => globalThis.dsBotApp?.pickLibraryFolders?.(),
    noteSessionTitle,
    openAgentWorkspace: onAdded => ui.set(state => ({ ...state, workspaceEditor: { onAdded } })),
    editAgentWorkspace: workspace => ui.set(state => ({ ...state, workspaceEditor: { workspace } })),
    closeAgentWorkspace: () => ui.set(state => state.workspaceEditor ? { ...state, workspaceEditor: null } : state),
    setAgentWorkspaceCollapsed: (id, collapsed) => ui.set(state => {
      if (state.agentWorkspaceFolds[id] === collapsed) return state
      return { ...state, agentWorkspaceFolds: { ...state.agentWorkspaceFolds, [id]: collapsed } }
    }),
    openSidebarPanel: id => {
      actions.closeInbox()
      if (id === FLOW_ID || id === SAYHAND_ID) {
        actions.closeNewChat()
        actions.closePanel()
        actions.closePalette()
      }
      ui.set(state => ({ ...state, libraryRequest: null, pluginCenterOpen: false, agentPage: null, sidebarPanelId: id }))
    },
    closeSidebarPanel: () => ui.set(state => state.sidebarPanelId === null ? state : { ...state, sidebarPanelId: null }),
    openAutomations: () => {
      actions.closePanel()
      ui.set(state => ({ ...state, libraryRequest: null, pluginCenterOpen: false, sidebarPanelId: null, agentPage: 'automations' }))
    },
    closeAgentPage: () => ui.set(state => state.agentPage === null ? state : { ...state, agentPage: null }),
    openPluginCenter: () => {
      actions.closeInbox()
      actions.closeNewChat()
      actions.closePanel()
      actions.closePalette()
      ui.set(state => state.pluginCenterOpen ? state : { ...state, groupActivity: null, libraryRequest: null, agentPage: null, sidebarPanelId: null, pluginCenterOpen: true })
    },
    closePluginCenter: () => ui.set(state => state.pluginCenterOpen ? { ...state, pluginCenterOpen: false } : state),
    openLibrary: (request) => {
      if (request?.sessionId && (request.sessionId !== shown.getSnapshot() || roster.getSnapshot().readOnly)) return false
      actions.closeInbox()
      actions.closeNewChat()
      actions.closePanel()
      ui.set(state => ({ ...state, groupActivity: null, pluginCenterOpen: false, agentPage: null, sidebarPanelId: null, libraryRequest: request?.sessionId ? { ...request, mode: 'reference' } : { mode: 'library' } }))
      return true
    },
    closeLibrary: expected => ui.set(state => (
      state.libraryRequest && (!expected || expected === state.libraryRequest) ? { ...state, libraryRequest: null } : state
    )),
    openNewChat: (...args) => { actions.closeLibrary(); actions.closePluginCenter(); return baseActions.openNewChat(...args) },
    openPalette: (...args) => { actions.closeLibrary(); actions.closePluginCenter(); return baseActions.openPalette(...args) },
    openSettings: (...args) => { actions.closeLibrary(); return baseActions.openSettings(...args) },
    openModels: () => actions.openSettings('models'),
    openPlugins: (focus = null) => actions.openSettings('plugins', focus),
    openConnectors: () => { actions.closeLibrary(); return baseActions.openConnectors() },
    openInbox: () => {
      if (surface.getSnapshot().mode !== 'bot') return
      actions.closeSidebarPanel()
      actions.closeLibrary()
      actions.closePluginCenter()
      baseActions.openInbox()
      navigationHistory.syncNow()
    },
    closePanel: () => {
      baseActions.closePanel()
      ui.set(state => (state.rightPanel !== null || state.panelYield ? { ...state, rightPanel: null, panelYield: false } : state))
    },
    closeOverlay: () => {
      if (ui.getSnapshot().groupActivity) {
        actions.closeGroupActivity()
        return
      }
      const hadDialog = Boolean(ui.getSnapshot().newChat || ui.getSnapshot().exchange)
      baseActions.closeOverlay()
      if (!hadDialog) {
        ui.set(state => (state.details === null && (state.rightPanel !== null || state.panelYield) ? { ...state, rightPanel: null, panelYield: false } : state))
      }
    },
    toggleDetails: (id, force) => {
      const reveal = ui.getSnapshot().inbox === true
      actions.closeInbox()
      baseActions.toggleDetails(id, force || reveal)
      ui.set(state => (state.details === null && (state.rightPanel !== null || state.panelYield) ? { ...state, rightPanel: null, panelYield: false } : state))
    },
    followPanel: (id) => {
      if (ui.getSnapshot().inbox === true) return
      baseActions.followPanel(id)
    },
    showDetails: (id, tab) => { actions.closeInbox(); baseActions.showDetails(id, tab) },
    renameBot: (id) => { actions.closeInbox(); baseActions.renameBot(id) },
    setPanelView: (view) => { actions.closeInbox(); baseActions.setPanelView(view) },
    openTask: (...args) => { actions.closeInbox(); baseActions.openTask(...args) },
    openSideChat: (...args) => { actions.closeInbox(); baseActions.openSideChat(...args) },
    newSideChat: async (...args) => {
      const value = await baseActions.newSideChat(...args)
      actions.closeInbox()
      return value
    },
    agentSideOwner: id => agentSideSessions.get(id),
    refreshAgentSideChats: async (sessionId) => {
      const owner = agentSideSessions.get(sessionId)
      const agentId = owner?.agentId ?? roster.getSnapshot().agentOf?.[sessionId]
      if (!agentId) return []
      const requestSeq = ++sideListSeq
      const epoch = sideListEpoch
      const result = await call('session-side-list', { sessionId })
      if (epoch !== sideListEpoch) return ui.getSnapshot().agentSideCatalog?.rootSessionId === sessionId
        ? ui.getSnapshot().agentSideCatalog.sessions : []
      const rootSessionId = result?.rootSessionId ?? owner?.rootSessionId ?? sessionId
      const rows = (Array.isArray(result?.sessions) ? result.sessions : [])
        .filter(row => typeof row?.id === 'string' && row.id && row.id !== rootSessionId)
        .map(row => ({ ...row, agentId, rootSessionId }))
      for (const row of rows) agentSideSessions.set(row.id, row)
      if (requestSeq === sideListSeq) ui.set(state => ({ ...state, agentSideCatalog: { rootSessionId, sessions: rows } }))
      return rows
    },
    openAgentSideChat: (sessionId) => {
      const side = agentSideSessions.get(sessionId)
      if (!side) return false
      actions.closeLibrary()
      actions.closePluginCenter()
      if (shown.getSnapshot() !== side.rootSessionId) actions.openAgentSession(side.rootSessionId)
      const tabId = `agent-side:${sessionId}`
      openWorkspaceTab(tabId, prev => ({ ...prev, sideChats: { ...prev.sideChats, [tabId]: side } }), side.rootSessionId)
      return true
    },
    newAgentSideChat: (sourceSessionId) => {
      const sessionId = agentSideSessions.get(sourceSessionId)?.rootSessionId ?? sourceSessionId
      if (roster.getSnapshot().readOnly || !isAgentSessionId(sessionId)) return Promise.resolve(undefined)
      if (agentSideInFlight.has(sessionId)) return agentSideInFlight.get(sessionId)
      const task = (async () => {
        const agentId = roster.getSnapshot().agentOf?.[sessionId]
        const result = await call('session-side-create', { sessionId })
        if (typeof result?.sessionId !== 'string' || !result.sessionId) throw new Error(t('The side conversation could not be created.'))
        const side = { id: result.sessionId, title: result.title, createdAt: result.createdAt,
          parentSessionId: result.parentSessionId ?? sessionId, rootSessionId: result.rootSessionId ?? sessionId, agentId }
        agentSideSessions.set(side.id, side)
        if (shown.getSnapshot() === side.rootSessionId) actions.openAgentSideChat(side.id)
        void actions.refreshAgentSideChats(sessionId).catch(error => actions.reportError(error, 'side-chat'))
        return side
      })().catch(error => { actions.reportError(error, 'side-chat'); return undefined }).finally(() => agentSideInFlight.delete(sessionId))
      agentSideInFlight.set(sessionId, task)
      return task
    },
    openAgentMessageVersion: (sessionId, executionId, { anchor, ordinal, role } = {}) => {
      const versionId = executionId ?? sessionId
      const match = /^event:(\d+)$/.exec(anchor ?? '')
      const jump = messageJumpTarget(versionId, {
        ...(match ? { seq: Number(match[1]), messageId: anchor } : {}),
        ...(Number.isInteger(ordinal) ? { turn: ordinal } : {}),
        ...(role ? { role } : {}),
      })
      return actions.openAgentSession(sessionId, { executionId: versionId, jump })
    },
    setAgentSessionPinned: (sessionId, pinned) => writeAgentSessionFlag(sessionId, 'agent-session-pin', 'pinned', pinned === true),
    markAgentSessionUnread: (sessionId) => {
      if (enterAgentReadingView === sessionId) enterAgentReadingView = null
      return writeAgentSessionFlag(sessionId, 'agent-session-unread', 'unread', true)
    },
    listAgentSessionApps: async (sessionId) => {
      if (!isAgentSessionId(sessionId) || agentSideSessions.has(sessionId)) return null
      const bridge = typeof window !== 'undefined' ? window.dsBotApp?.openInApp : null
      if (typeof bridge?.list !== 'function') return null
      return bridge.list({ sessionId, path: '' })
    },
    openAgentSessionInApp: async (sessionId, appId) => {
      if (!isAgentSessionId(sessionId) || agentSideSessions.has(sessionId)) return
      const bridge = typeof window !== 'undefined' ? window.dsBotApp?.openInApp : null
      if (typeof bridge?.open !== 'function') throw new Error('Opening in an app is not available on this host')
      return bridge.open(appId, { sessionId, path: '' })
    },
    canEditAgentMessage: executionId => {
      const snap = roster.getSnapshot()
      const logicalId = agentConversationId(snap, executionId)
      return !snap.readOnly && shown.getSnapshot() === logicalId && isAgentSessionId(logicalId)
        && !agentSideSessions.has(executionId) && activeAgentExecution(snap, logicalId) === executionId
    },
    editAgentMessage: async (executionId, { seq, text, requestId }) => {
      if (!actions.canEditAgentMessage(executionId)) throw new Error('This message is no longer available to edit')
      const sessionId = agentConversationId(roster.getSnapshot(), executionId)
      const result = await call('agent-message-edit', { sessionId, executionId, seq, text, requestId })
      ui.set(state => state.agentHistoryView?.sessionId === sessionId && state.agentHistoryView.executionId === executionId
        ? { ...state, agentHistoryView: null, messageJump: null } : state)
      await pull().catch(() => {})
      void refreshClassicSessions()
      return result
    },
    setClassicWorkDir: async (sessionId, path) => {
      const snap = roster.getSnapshot()
      if (snap.readOnly) return undefined
      const agentId = (sessionId && (snap.agentOf?.[sessionId] ?? pendingAgentSessions.get(sessionId))) ?? (snap.agents ?? [])[0]?.id
      if (!agentId) return undefined
      const prevRow = sessionId ? sessions.getSnapshot().byId?.[sessionId] : undefined
      const wasBlank = prevRow?.blank === true && !prevRow.projectionValues?.turnOutline?.length && !hasAgentDraft(sessionId)
      const nextId = await actions.newAgentSession(agentId, { workDir: typeof path === 'string' ? path : '' })
      if (wasBlank && nextId && sessionId !== nextId) {
        void actions.archiveAgentSession(agentId, sessionId).catch(() => {})
      }
      return nextId
    },
    stopAgent: (agentId, sessionId) => after(call('stop-agent', sessionId ? { agentId, sessionId } : { agentId })),
    stopSubagent: (target, parentSessionId) => {
      if (typeof target !== 'string') return call('session-subagent-stop', target)
      return after(call('stop-subagent', { sessionId: target, ...(parentSessionId ? { parentSessionId } : {}) }))
    },
    sessionControls: sessionId => call('session-controls', { sessionId }),
    subagentControls: context => call('session-subagent-controls', context),
    sendSubagent: (context, text, options = {}) => call('session-subagent-send', { ...context, text, ...options }),
    selectSubagentModel: (context, ref, reasoningEffort) => call('session-subagent-model', { ...context, ref, ...(reasoningEffort !== undefined ? { reasoningEffort } : {}) }),
    selectSessionModel: (sessionId, ref, effort) => after(call('session-model', {
      sessionId,
      ...(ref !== undefined ? { ref } : {}),
      ...(effort !== undefined ? { effort } : {}),
    })),
    setSessionPermission: (sessionId, preset) => after(call('session-permission', { sessionId, preset })),
    sessionCommands: (sessionId, options) => call('session-commands', {
      sessionId,
      ...(options?.wake ? { wake: true } : {}),
    }),
    runSessionCommand: (sessionId, line, extra) => after(call('session-command-run', {
      sessionId,
      line,
      ...(extra?.images?.length ? { images: extra.images } : {}),
      ...(extra?.files?.length ? { files: extra.files } : {}),
    })),
    sessionSkills: sessionId => call('session-skills', { sessionId }),
    sessionPlugins: () => call('engine-plugins-list'),
    sessionFiles: (sessionId, query = '') => call('session-files', { sessionId, query }),
    recordSessionFeedback: (sessionId, { text, category } = {}) => after(call('session-feedback', {
      sessionId,
      ...(typeof text === 'string' && text.trim() !== '' ? { text: text.trim() } : {}),
      ...(typeof category === 'string' && category !== '' ? { category } : {}),
    })),
    uploadAttachment: (file, opts) => uploadAttachmentHttp(file, opts),
    answerUserQuestion: (sessionId, requestId, answers) => after(call('session-question-answer', { sessionId, requestId, answers })),
    dismissUserQuestion: (sessionId, requestId) => after(call('session-question-dismiss', { sessionId, requestId })),
    holdUserQuestion: (sessionId, requestId, held = true) => after(call('session-question-hold', { sessionId, requestId, held })),
    updateSessionQueue: (sessionId, itemId, action) => after(call('session-queue-update', { sessionId, itemId, action })),
    resumeSessionQueue: sessionId => after(call('session-queue-update', { sessionId, action: { kind: 'resume' } })),
    steerSessionQueue: (sessionId, itemIds) => after(call('session-queue-update', {
      sessionId,
      ...(Array.isArray(itemIds) && itemIds.length > 0 ? { itemIds } : {}),
      action: { kind: 'steer-all' },
    })),
    sendSessionQueue: (sessionId, itemIds) => after(call('session-queue-update', {
      sessionId,
      ...(Array.isArray(itemIds) && itemIds.length > 0 ? { itemIds } : {}),
      action: { kind: 'send-all' },
    })),
    createClassicSession: (options = {}) => {
      const snap = roster.getSnapshot()
      if (snap.readOnly) return undefined
      const agent = (snap.agents ?? [])[0]
      return agent ? actions.newAgentSession(agent.id, options) : actions.addAgent(options)
    },
    startAutomationDraft: () => actions.createClassicSession({
      draftText: t('Help me set up an automation. Ask what to do, when it should run (including the time zone), and where to deliver the results. Show me the proposed schedule and wait for my confirmation before creating it.'),
    }),
    startPresetCreator: async ({ draft = false } = {}) => {
      const snap = roster.getSnapshot()
      if (snap.readOnly) return undefined
      const prevShown = shown.getSnapshot()
      if (prevShown && !isAgentSessionId(prevShown)) lastTeamSession = prevShown
      if (surface.getSnapshot().mode !== 'agent') {
        clearShown()
        surface.set({ mode: 'agent' })
        writeMode('agent')
      }
      const workspaceId = isAgentSessionId(prevShown) ? sessions.getSnapshot().byId[prevShown]?.workspaceId : undefined
      const result = await actions.createClassicSession({ agentPreset: 'cordis', workspaceId,
        ...(draft ? { draftText: t('Help me create a MoMo agent plugin. Ask what it should do, then walk me through designing, testing, and installing it.') } : {}) })
      if (result !== undefined) actions.closeSettings()
      return result
    },
    addForgeCommentToDraft: detail => {
      const { sessionId } = detail
      if (!isAgentSessionId(sessionId) || roster.getSnapshot().readOnly) return false
      const text = formatForgeDraft(detail, t)
      if (!text) return false
      chat.emit('agent-draft-append', { sessionId, text })
      return true
    },
    addAgentWorkspace: async (path) => {
      if (roster.getSnapshot().readOnly) return
      const result = await call('engine-classic-workspace-add', { path })
      await actions.createClassicSession({ workspaceId: result.id })
      await refreshClassicSessions()
      return result
    },
    updateAgentWorkspace: async (id, directories, expected) => {
      if (roster.getSnapshot().readOnly) return
      const result = await call('engine-classic-workspace-directories-set', { id, directories, expected })
      await refreshClassicSessions()
      return result
    },
    refreshLocale: () => pull().catch(() => {}),
    refreshClassicSessions: async () => {
      await pull().catch(() => {})
      await refreshClassicSessions()
    },
    steerQueued: async (sessionId) => {
      if (!sessionId) return
      const rows = sessionQueues.getSnapshot()[sessionId] ?? []
      const ids = rows
        .filter(row => typeof row?.id === 'string' && row.id !== '' && row?.source?.kind === 'user')
        .map(row => row.id)
      if (ids.length === 0) return
      try {
        if (roster.getSnapshot().byId?.[sessionId] !== undefined && typeof actions.steerQueueBatch === 'function') {
          try {
            const result = await actions.steerQueueBatch(sessionId, ids)
            if (result?.fallback !== true) return
          } catch (error) {
            if (error?.code !== 'bot/not-found') throw error
          }
        }
        await actions.steerSessionQueue(sessionId, ids)
      } catch {
        actions.reportError?.(new Error(t('Couldn’t steer the queued messages. Try again.')), 'steer-queue')
      }
    },
    openMoMoAccount: target => actions.openSettings('momo-account', target === 'momo-cloud-models' ? target : null),
    getMoMoAccountStatus: async () => roster.getSnapshot().readOnly ? null : (await call('momo-account-connection'))?.state,
    refreshMoMoModelSetup: async () => {
      const endpoint = roster.getSnapshot().momoAccountConnection?.state === 'connected' ? 'momo-account-refresh' : 'momo-account-status'
      try { await call(endpoint) }
      finally { await pull().catch(() => {}) }
    },
    openShortcuts: () => ui.set(state => ({ ...state, shortcuts: true, menu: null, palette: null, groupSearch: null })),
    closeShortcuts: () => ui.set(state => (state.shortcuts ? { ...state, shortcuts: false } : state)),
    hasRightSidebar: () => true,
    openAgentSubagents: (sessionId) => {
      if (!isShownRootAgentSession(sessionId)) return false
      openWorkspaceTab('agent-subagents', prev => ({ ...prev, agentSubagents: { sessionId } }), sessionId)
      return true
    },
    openAgentSubagentConversation: (sessionId, path) => {
      if (!isShownRootAgentSession(sessionId) || roster.getSnapshot().readOnly
        || !Array.isArray(path) || path.at(-1)?.mode !== 'continuable') return false
      const chain = []
      const seen = new Set([sessionId])
      let parentSessionId = sessionId
      for (const entry of path) {
        const id = entry?.sessionId
        if (typeof id !== 'string' || !id || seen.has(id) || entry.parentSessionId !== parentSessionId
          || !['continuable', 'one-shot', 'one_shot', 'unknown'].includes(entry.mode)) return false
        const mode = entry.mode === 'one_shot' ? 'one-shot' : entry.mode
        chain.push({ sessionId: id, parentSessionId, mode, label: typeof entry.label === 'string' ? entry.label : undefined })
        parentSessionId = id
        seen.add(id)
      }
      ui.set(state => ({ ...state, agentSubagentConversation: { sessionId, path: chain } }))
      return true
    },
    finishAgentSubagentConversation: (request) => {
      if (request) ui.set(state => state.agentSubagentConversation === request ? { ...state, agentSubagentConversation: null } : state)
    },
    jumpToAgentMessage: (sessionId, target) => {
      if (!isShownRootAgentSession(sessionId)) return false
      const jump = messageJumpTarget(sessionId, target)
      if (!jump || jump.sessionId !== sessionId || jump.sessionIds?.some(id => id !== sessionId)) return false
      ui.set(state => ({ ...state, messageJump: jump }))
      return true
    },
    openSessionTrace: (sessionId, target = {}) => {
      if (typeof sessionId !== 'string' || sessionId === '') return
      openWorkspaceTab('trajectory', prev => ({ ...prev, trace: {
        sessionId,
        ...(isShownRootAgentSession(sessionId) ? { agentRoot: true } : {}),
        turn: Number.isSafeInteger(target.turn) ? target.turn : null,
        seq: Number.isSafeInteger(target.seq) ? target.seq : null,
        nonce: (prev.trace?.nonce ?? 0) + 1,
      } }), sessionId)
    },
    openFiles: () => openWorkspaceTab('files'),
    revealFolder: (input) => {
      const raw = typeof input === 'string' ? input : (typeof input?.path === 'string' ? input.path : '')
      const target = raw.replace(/[\\/]+$/, '')
      const revealSessionId = typeof input?.sessionId === 'string' && input.sessionId !== '' ? input.sessionId : null
      openWorkspaceTab('files', prev => ({
        ...prev,
        revealDir: target,
        revealNonce: (prev?.revealNonce ?? 0) + 1,
      }), revealSessionId)
    },
    openFile: (path) => {
      const target = typeof path === 'string' ? path : (typeof path?.path === 'string' ? path.path : '')
      if (target === '') return
      const explicitSessionId = typeof path?.sessionId === 'string' && path.sessionId !== '' ? path.sessionId : null
      const explicitBotId = typeof path?.botId === 'string' && path.botId !== '' ? path.botId : null
      const uiSnap = ui.getSnapshot()
      const shownSid = shown.getSnapshot?.()
      const detailsSid = typeof uiSnap?.details === 'string' && uiSnap.details !== '' ? uiSnap.details : null
      const fileSessionId = explicitSessionId ?? (typeof shownSid === 'string' && shownSid !== '' ? shownSid : detailsSid)
      const rosterSnap = roster.getSnapshot?.() ?? null
      const resolveOwningBotId = (sid) => {
        if (!sid || !rosterSnap) return null
        const direct = rosterSnap.byId?.[sid]
        if (direct?.id) return direct.id
        const found = (rosterSnap.bots ?? []).find(item => item?.id === sid || item?.sessionId === sid || (Array.isArray(item?.parts) && item.parts.includes(sid)))
        return found?.id ?? null
      }
      const fileBotId = explicitBotId ?? resolveOwningBotId(fileSessionId)
      const isDir = path?.isDir === true || (/[\\/]$/.test(target) && target !== '/' && !/^[A-Za-z]:[\\/]$/.test(target))
      if (isDir) {
        actions.revealFolder({ path: target, sessionId: fileSessionId })
        return
      }
      const fileRoot = typeof path?.root === 'string' && path.root !== '' ? path.root : null
      const fileLine = Number.isInteger(path?.line) && path.line > 0 ? path.line : null
      const fileEndLine = Number.isInteger(path?.endLine) && path.endLine > 0 ? path.endLine : null
      const fileFallback = typeof path?.onUnavailable === 'function' ? path.onUnavailable : null
      const fileCanvasEntry = typeof path?.canvasEntry === 'string' ? path.canvasEntry : null
      const fileCanvasFragment = typeof path?.canvasFragment === 'string' && /^#[^\p{Cc}]{0,299}$/u.test(path.canvasFragment) ? path.canvasFragment : ''
      const fallbackOwnerId = uiSnap?.details ?? shown.getSnapshot?.() ?? fileSessionId ?? rosterSnap?.mainBotId ?? rosterSnap?.bots?.[0]?.id ?? null
      const currentPanel = uiSnap?.rightPanel ?? (uiSnap?.details === null && fallbackOwnerId ? store.closedPanel(fallbackOwnerId)?.rightPanel ?? null : null)
      const existingEntries = Object.values(currentPanel?.previews ?? {})
      const normTarget = normalizePreviewPosix(target)
      const targetIsAbs = normTarget.startsWith('/') || /^[a-z]:\//.test(normTarget)
      const activeSid = fileSessionId ?? currentPanel?.sessionId ?? uiSnap?.subject ?? null
      const resolvePrimaryRootFor = (sid, botId) => {
        if (!sid || !rosterSnap) return null
        const room = rosterSnap.roomsById?.[sid]
          ?? (rosterSnap.rooms ?? []).find(item => item.id === sid || item.sessionId === sid || (item.parts ?? []).includes(sid))
          ?? null
        if (room) {
          if (room.workDir) return room.workDir
          if (botId && Array.isArray(room.members) && room.members.includes(botId)) {
            return rosterSnap.byId?.[botId]?.workDir || null
          }
          return null
        }
        const bot = rosterSnap.byId?.[sid]
          ?? (rosterSnap.bots ?? []).find(item => item.id === sid || item.sessionId === sid || (item.parts ?? []).includes(sid))
          ?? null
        return bot?.workDir || null
      }
      const primaryRoot = resolvePrimaryRootFor(activeSid, fileBotId)
      const effectiveRoot = fileRoot ?? (targetIsAbs ? null : primaryRoot)
      const targetCanon = canonicalPreviewPath(target, effectiveRoot)
      const matchedExisting = existingEntries.find((entry) => {
        if (!entry) return false
        if ((entry.sessionId ?? null) !== fileSessionId) return false
        if ((entry.botId ?? null) !== fileBotId) return false
        const entryNorm = normalizePreviewPosix(entry.path)
        const entryIsAbs = entryNorm.startsWith('/') || /^[a-z]:\//.test(entryNorm)
        const entryPrimaryRoot = resolvePrimaryRootFor(entry.sessionId ?? activeSid, entry.botId ?? null)
        const entryRoot = entry.root ?? (entryIsAbs ? null : entryPrimaryRoot)
        if (!targetIsAbs && effectiveRoot === null && entryRoot !== null) return false
        const entryCanon = canonicalPreviewPath(entry.path, entryRoot)
        return entryCanon !== '' && entryCanon === targetCanon
      })
      const baseTabId = previewTabIdFor(target, explicitBotId ? `${explicitSessionId ?? activeSid ?? ''}:${explicitBotId}` : explicitSessionId, effectiveRoot)
      const occupying = currentPanel?.previews?.[baseTabId] ?? null
      const occupiedByOther = occupying !== null && (
        (occupying.sessionId ?? null) !== fileSessionId
        || (occupying.botId ?? null) !== fileBotId
      )
      const tabId = matchedExisting?.id ?? (
        occupiedByOther
          ? previewTabIdFor(target, `${fileSessionId ?? ''}|${fileBotId ?? ''}`, effectiveRoot, { forceScope: true })
          : baseTabId
      )
      openWorkspaceTab(tabId, (prev) => {
        const rawPrev = prev.previews?.[tabId] ?? null
        const prevEntry = rawPrev !== null
          && (rawPrev.sessionId ?? null) === fileSessionId
          && (rawPrev.botId ?? null) === fileBotId
          ? rawPrev
          : null
        const nextLineNonce = fileLine !== null ? ((prevEntry?.lineNonce ?? 0) + 1) : (prevEntry?.lineNonce ?? 0)
        const nextPreviews = {
          ...prev.previews,
          [tabId]: {
            id: tabId,
            path: matchedExisting && prevEntry?.root && !fileRoot ? prevEntry.path : target,
            line: fileCanvasEntry ? null : fileLine ?? prevEntry?.line ?? null,
            endLine: fileCanvasEntry ? null : fileLine !== null ? fileEndLine : (prevEntry?.endLine ?? null),
            lineNonce: nextLineNonce,
            sessionId: fileSessionId ?? prevEntry?.sessionId ?? null,
            botId: fileBotId ?? prevEntry?.botId ?? null,
            root: fileRoot ?? (matchedExisting ? (prevEntry?.root ?? null) : null),
            resolvedRoot: effectiveRoot ?? (matchedExisting ? (prevEntry?.resolvedRoot ?? null) : null),
            fallback: fileFallback ?? prevEntry?.fallback ?? null,
            ...(fileCanvasEntry ? { canvasEntry: fileCanvasEntry, canvasFragment: fileCanvasFragment } : {}),
          },
        }
        return syncActivePreviewFields({ ...prev, previews: nextPreviews })
      }, fileSessionId)
    },
    openMarkdownPreview: ({ id, title, content, sessionId: docSessionId = null } = {}) => {
      if (typeof content !== 'string' || content.trim() === '') return
      const label = typeof title === 'string' && title.trim() !== '' ? title.trim() : t('Plan')
      const rawId = typeof id === 'string' && id.trim() !== '' ? id.trim() : label
      const baseTabId = `preview:doc:${rawId}`
      const uiSnap = ui.getSnapshot()
      const shownSid = shown.getSnapshot?.()
      const detailsSid = typeof uiSnap?.details === 'string' && uiSnap.details !== '' ? uiSnap.details : null
      const ownerSessionId = (typeof docSessionId === 'string' && docSessionId !== '' ? docSessionId : null)
        ?? (typeof shownSid === 'string' && shownSid !== '' ? shownSid : detailsSid)
      const rosterSnap = roster.getSnapshot?.() ?? null
      const ownerBot = ownerSessionId && rosterSnap
        ? (rosterSnap.byId?.[ownerSessionId] ?? (rosterSnap.bots ?? []).find(item => item?.id === ownerSessionId || item?.sessionId === ownerSessionId || (Array.isArray(item?.parts) && item.parts.includes(ownerSessionId))))
        : null
      const ownerBotId = ownerBot?.id ?? null
      const fallbackOwnerId = uiSnap?.details ?? shown.getSnapshot?.() ?? ownerSessionId ?? rosterSnap?.mainBotId ?? rosterSnap?.bots?.[0]?.id ?? null
      const currentPanel = uiSnap?.rightPanel ?? (uiSnap?.details === null && fallbackOwnerId ? store.closedPanel(fallbackOwnerId)?.rightPanel ?? null : null)
      const occupying = currentPanel?.previews?.[baseTabId] ?? null
      const occupiedByOther = occupying !== null && (
        (occupying.sessionId ?? null) !== ownerSessionId
        || (occupying.botId ?? null) !== ownerBotId
      )
      const tabId = occupiedByOther
        ? `preview:doc:${ownerSessionId ?? ''}|${ownerBotId ?? ''}:${rawId}`
        : baseTabId
      openWorkspaceTab(tabId, (prev) => {
        const nextPreviews = {
          ...prev.previews,
          [tabId]: {
            id: tabId,
            path: label,
            virtual: true,
            kind: 'markdown',
            text: content,
            sessionId: ownerSessionId ?? prev.sessionId ?? null,
            botId: ownerBotId,
          },
        }
        return syncActivePreviewFields({ ...prev, previews: nextPreviews })
      }, ownerSessionId)
    },
    consumeTerminalNonce: (nonce) => {
      if (!nonce) return
      ui.set((state) => {
        if (!state.rightPanel || state.rightPanel.terminalNonce !== nonce) return state
        return { ...state, rightPanel: { ...state.rightPanel, terminalNonce: 0 } }
      })
    },
    setRightPanelTab: (tabId) => {
      if (tabId === 'agent-subagents') {
        const sessionId = ui.getSnapshot().rightPanel?.agentSubagents?.sessionId
        if (sessionId) actions.openAgentSubagents(sessionId)
        return
      }
      openWorkspaceTab(tabId, (prev) => {
        if (tabId === 'preview' && !prev.previews?.preview) {
          const firstPreviewId = prev.tabs.find(id => isPreviewTabId(id) && prev.previews?.[id])
          if (firstPreviewId) {
            return syncActivePreviewFields({
              ...prev,
              tabs: prev.tabs.filter(id => id !== 'preview'),
              tab: firstPreviewId,
            })
          }
        }
        return syncActivePreviewFields(prev)
      })
    },
    closeWorkspaceTab: (tabId) => {
      if (typeof tabId !== 'string' || tabId === '') return
      const snap = roster.getSnapshot()
      let held
      ui.set((state) => {
        if (!state.rightPanel) return state
        const prev = normalizeRightPanel(state.rightPanel)
        const targetId = tabId === 'preview' && !prev.tabs.includes('preview')
          ? (isPreviewTabId(prev.tab) ? prev.tab : prev.tabs.find(id => isPreviewTabId(id)) ?? tabId)
          : tabId
        const restoreCollapsed = prev.collapsedPreviewTabs.includes(targetId)
        const remaining = prev.tabs.filter(id => id !== targetId)
        const nextPreviews = { ...prev.previews }
        if (isPreviewTabId(targetId)) delete nextPreviews[targetId]
        const { [targetId]: from, ...openedFrom } = prev.openedFrom ?? {}
        const owner = snap.byId?.[state.details]?.id ?? snap.roomsById?.[state.details]?.id
        const back = state.view === 'workspace' && prev.tab === targetId && (state.workerTabs?.[owner] ?? []).some(tab => tab.id === from)
          ? { view: 'worker', worker: from } : null
        if (remaining.length > 0) {
          const sideChats = { ...prev.sideChats }
          delete sideChats[targetId]
          const peeked = prev.peek === targetId ? remaining.findLast(id => prev.collapsedPreviewTabs.includes(id)) ?? null : null
          const nextPeek = prev.peek === targetId ? peeked : prev.peek
          const nextCollapsed = prev.collapsedPreviewTabs.filter(id => id !== targetId)
          const nextRightPanel = syncActivePreviewFields({
            ...prev,
            tabs: remaining,
            tab: prev.tab === targetId ? peeked ?? remaining[remaining.length - 1] : prev.tab,
            peek: nextPeek,
            peekFrom: (nextPeek || nextCollapsed.length > 0) ? prev.peekFrom : null,
            previews: nextPreviews,
            openedFrom,
            collapsedPreviewTabs: nextCollapsed,
            ...(targetId === 'changes' ? { changes: null } : {}),
            ...(targetId === 'trajectory' ? { trace: null } : {}),
            ...(targetId === 'agent-subagents' ? { agentSubagents: null } : {}),
            ...(targetId.startsWith('agent-side:') ? { sideChats } : {}),
            ...(targetId === 'terminal' ? { terminalNonce: 0 } : {}),
          })
          if (prev.peek === targetId && peeked === null && state.view === 'workspace' && prev.tab === targetId) {
            const from = prev.peekFrom ?? {}
            const panel = remaining.includes(from.tab)
              ? syncActivePreviewFields({ ...nextRightPanel, tab: from.tab, peek: null, peekFrom: null })
              : { ...nextRightPanel, peek: null, peekFrom: null }
            saveSessionWorkspace(shown.getSnapshot(), panel)
            held = { id: state.details, panel, from }
            return { ...state, ...CLOSED_PANEL }
          }
          saveSessionWorkspace(shown.getSnapshot(), nextRightPanel)
          return {
            ...state,
            rightPanel: nextRightPanel,
            ...back,
          }
        }
        saveSessionWorkspace(shown.getSnapshot(), null)
        if (back) return { ...state, rightPanel: null, ...back }
        if (state.view !== 'workspace') return { ...state, rightPanel: null }
        const subjectId = state.details
        const bot = subjectId ? snap.byId?.[subjectId] : undefined
        const room = subjectId ? snap.roomsById?.[subjectId] : undefined
        if (!restoreCollapsed && (bot || room)) {
          const hasSide = Boolean(bot && state.side && (snap.sideChats?.[bot.id] ?? []).some(entry => entry?.id === state.side))
          const hasBotBrowser = Boolean(
            bot
            && snap.browser === true
            && hasBrowser
            && (browserTabs.getSnapshot()[bot.id]?.ids?.length ?? 0) > 0,
          )
          return {
            ...state,
            rightPanel: null,
            view: hasSide ? 'side' : hasBotBrowser ? 'browser' : 'details',
            ...(hasSide ? {} : { side: null }),
            renaming: false,
            tab: null,
          }
        }
        if (!restoreCollapsed && surface.getSnapshot().mode === 'agent'
          && snap.browser === true
          && hasBrowser
          && (browserTabs.getSnapshot()[CLASSIC_BROWSER_OWNER]?.ids?.length ?? 0) > 0) {
          return {
            ...state,
            rightPanel: null,
            view: 'browser',
            renaming: false,
            tab: null,
            side: null,
            task: null,
          }
        }
        held = { id: state.details, panel: null, from: (prev.peek === targetId || restoreCollapsed) ? prev.peekFrom : null }
        return { ...state, ...CLOSED_PANEL }
      })
      if (held?.id) store.keepClosedPanel(held.id, held.panel, held.from)
    },
    closeOtherWorkspaceTabs: (keepTabId) => {
      if (typeof keepTabId !== 'string' || keepTabId === '') return
      ui.set((state) => {
        if (!state.rightPanel) return state
        const prev = normalizeRightPanel(state.rightPanel)
        if (!prev.tabs.includes(keepTabId)) return state
        const remaining = [keepTabId]
        const nextPreviews = {}
        if (isPreviewTabId(keepTabId) && prev.previews?.[keepTabId]) nextPreviews[keepTabId] = prev.previews[keepTabId]
        const nextRightPanel = syncActivePreviewFields({
          ...prev,
          tabs: remaining,
          tab: keepTabId,
          previews: nextPreviews,
          collapsedPreviewTabs: prev.collapsedPreviewTabs.filter(id => id === keepTabId),
          ...(keepTabId !== 'changes' ? { changes: null } : {}),
          ...(keepTabId !== 'agent-subagents' ? { agentSubagents: null } : {}),
          ...(keepTabId !== 'terminal' ? { terminalNonce: 0 } : {}),
        })
        saveSessionWorkspace(shown.getSnapshot(), nextRightPanel)
        return { ...state, rightPanel: nextRightPanel }
      })
    },
    closeWorkspaceTabsToRight: (anchorTabId) => {
      if (typeof anchorTabId !== 'string' || anchorTabId === '') return
      ui.set((state) => {
        if (!state.rightPanel) return state
        const prev = normalizeRightPanel(state.rightPanel)
        const idx = prev.tabs.indexOf(anchorTabId)
        if (idx < 0 || idx === prev.tabs.length - 1) return state
        const remaining = prev.tabs.slice(0, idx + 1)
        const keepSet = new Set(remaining)
        const nextPreviews = {}
        for (const [id, entry] of Object.entries(prev.previews ?? {})) {
          if (keepSet.has(id)) nextPreviews[id] = entry
        }
        const nextRightPanel = syncActivePreviewFields({
          ...prev,
          tabs: remaining,
          tab: keepSet.has(prev.tab) ? prev.tab : anchorTabId,
          previews: nextPreviews,
          collapsedPreviewTabs: prev.collapsedPreviewTabs.filter(id => keepSet.has(id)),
          ...(!keepSet.has('changes') ? { changes: null } : {}),
          ...(!keepSet.has('agent-subagents') ? { agentSubagents: null } : {}),
          ...(!keepSet.has('terminal') ? { terminalNonce: 0 } : {}),
        })
        saveSessionWorkspace(shown.getSnapshot(), nextRightPanel)
        return { ...state, rightPanel: nextRightPanel }
      })
    },
    closeRightPanel: () => actions.closePanel(),
    // The shortcut closes any page (`anyPage`); Classic Agent's header button goes from the browser to Files.
    toggleRightPanel: ({ anyPage = false } = {}) => {
      const state = ui.getSnapshot()
      const id = shown.getSnapshot()
      const snap = roster.getSnapshot()
      const inTeam = Boolean(id && (snap.byId?.[id] || snap.roomsById?.[id]))
      // A narrow window folds the open panel away: the toggle then brings it back.
      if (state.details && panelFolded(state.view)) ui.set(value => ({ ...value, panelYield: true }))
      else if (state.details && (anyPage || inTeam || state.view === 'workspace')) actions.closePanel()
      else if (inTeam || (!state.details && id && store.closedPanel(id)?.view === 'workspace')) actions.openPanel(id)
      else actions.openFiles()
    },
    mentionWorkspaceFile: (sessionId, relPath) => {
      const clean = String(relPath ?? '').trim()
      if (!clean) return
      const text = /\s/.test(clean) ? `@"${clean}" ` : `@${clean} `
      chat.emit('insert-file-mention', { sessionId: sessionId ?? shown.getSnapshot(), path: clean, text })
    },
    hasPluginMic: () => false,
    noteTurnFacts: (sessionId, facts) => sessionStore.noteTurnFacts(sessionId, facts),
    noteAgentSessionView: (sessionId, throughTurn) => {
      if (throughTurn === null && agentReadingView?.sessionId !== sessionId) return
      agentReadingView = throughTurn === null ? null : { sessionId, throughTurn }
      scheduleAgentReading()
    },
    noteSent: (sessionId, meta) => sessionStore.noteSent(sessionId, meta),
    noteReplyArrival: (sessionId, delta) => sessionStore.noteReplyArrival(sessionId, delta),
    reconnectFeed: () => { restartFeed() },
    canGoBack: () => navigationHistory.getSnapshot().back,
    canGoForward: () => navigationHistory.getSnapshot().forward,
    navigateHistory: direction => navigationHistory.navigate(direction),
  }

  const navigationHistory = createNavigationHistory({
    shown: shown.getSnapshot,
    roster,
    ui,
    mode: () => surface.getSnapshot().mode,
    isAgentSession: isAgentSessionId,
    currentPage: state => {
      if (state.libraryRequest?.mode === 'library') return 'library'
      if (state.pluginCenterOpen) return 'plugins'
      if (state.sidebarPanelId) return `panel:${state.sidebarPanelId}`
      return state.agentPage
    },
    canOpenPage: id => !id.startsWith('panel:') || Boolean(slots.resolveEntry(MAIN_PANEL_SLOT, id.slice(6))),
    applyTarget: (entry) => {
      if (entry.kind === 'session') {
        if (entry.surface === 'agent') actions.openAgentSession(entry.id)
        else actions.openSession(entry.id)
        return
      }
      // Restore the mode without creating a new chat that would later replace the page.
      if (surface.getSnapshot().mode !== entry.surface) void actions.setSurface(entry.surface, { createSession: false })
      if (entry.kind === 'inbox') actions.openInbox()
      else if (entry.id === 'library') actions.openLibrary()
      else if (entry.id === 'plugins') actions.openPluginCenter()
      else if (entry.id === 'automations') actions.openAutomations()
      else if (entry.id.startsWith('panel:')) actions.openSidebarPanel(entry.id.slice(6))
    },
  })
  for (const source of [shown, roster, ui, surface]) source.subscribe(navigationHistory.scheduleSync)

  // Running and the tool at work come with the team's state; the plugin reads them from
  // DSH's Session status and its own tool cells.
  roster.subscribe(followWork)
  work.subscribe(followWork)
  const isCovered = snap => inboxCoversChat(snap) || Boolean(snap.newChat) || snap.chatCovered === true
  let wasCovered = isCovered(ui.getSnapshot())
  ui.subscribe(() => {
    const covered = isCovered(ui.getSnapshot())
    if (wasCovered && !covered) {
      const active = shown.getSnapshot()
      if (active) setStatus(active, { completionUnread: false })
    }
    wasCovered = covered
  })

  const startAgentReading = () => {
    let selected = null
    let frame = null
    let attempt = null
    const requestFrame = typeof globalThis.requestAnimationFrame === 'function'
      ? callback => globalThis.requestAnimationFrame(callback) : callback => setTimeout(callback, 0)
    const cancelFrame = typeof globalThis.cancelAnimationFrame === 'function'
      ? handle => globalThis.cancelAnimationFrame(handle) : clearTimeout
    const acknowledge = () => {
      frame = null
      const state = ui.getSnapshot()
      const executionId = activeAgentExecution(roster.getSnapshot(), selected)
      if (!selected || sessionFlagPending > 0 || isCovered(state) || state.settings || state.memory || roster.getSnapshot().readOnly
        || document.hidden || document.hasFocus?.() === false || agentReadingView?.sessionId !== executionId) return
      const list = sessions.getSnapshot()
      if (!list.sessionUnreadAvailable || !Array.isArray(list.sessionReadStates)) return
      const record = list.sessionReadStates.find(item => item.sessionId === selected)
      if (!record?.manualUnread && enterAgentReadingView === selected) enterAgentReadingView = null
      if (!record || agentReadingView.throughTurn < record.completedTurn) return
      const preserveManual = enterAgentReadingView !== selected
      if (record.completedTurn <= record.readTurn && (preserveManual || !record.manualUnread)) return
      const sessionId = selected
      const throughTurn = record.completedTurn
      const key = JSON.stringify([sessionId, executionId, throughTurn])
      if (attempt === key) return
      attempt = key
      void writeAgentSessionFlag(sessionId, 'agent-session-unread', 'unread', false, { throughTurn, preserveManual })
        .catch(error => actions.reportError(error, 'agent-session'))
    }
    const schedule = () => {
      const id = shown.getSnapshot()
      const snap = roster.getSnapshot()
      const active = activeAgentExecution(snap, id)
      const history = ui.getSnapshot().agentHistoryView
      const past = history?.sessionId === id && history.executionId !== active
      const next = isShownRootAgentSession(id) && !past ? id : null
      if (next !== selected) {
        selected = next
        enterAgentReadingView = selected
        attempt = null
      }
      if (selected && frame === null) frame = requestFrame(acknowledge)
    }
    const retry = () => { attempt = null; schedule() }
    scheduleAgentReading = schedule
    const unsubscribe = [shown, surface, sessions, roster, ui].map(source => source.subscribe(schedule))
    document.addEventListener?.('visibilitychange', retry)
    window.addEventListener?.('focus', retry)
    schedule()
    return () => {
      scheduleAgentReading = () => {}
      enterAgentReadingView = null
      for (const stop of unsubscribe) stop()
      document.removeEventListener?.('visibilitychange', retry)
      window.removeEventListener?.('focus', retry)
      if (frame !== null) cancelFrame(frame)
    }
  }

  const start = () => {
    let stopped = false
    let timer
    let bootMisses = 0
    const read = () => {
      void pull().then(() => {
        if (stopped) return
        bootMisses = 0
        ui.set(state => (state.bootFailed ? { ...state, bootFailed: false } : state))
      }, (error) => {
        if (stopped) return
        console.warn('[ds-bot] state', error)
        if (!roster.getSnapshot().ready) {
          bootMisses += 1
          if (bootMisses >= 10) ui.set(state => (state.bootFailed ? state : { ...state, bootFailed: true }))
          actions.reportError(error, 'state')
        }
      })
    }
    const feed = createFeedController({
      store,
      sessionStore,
      openFeed,
      read,
      onNoteLive: (sid, kind, value) => actions.noteLive(sid, kind, value),
      onTitle: noteSessionTitle,
      isCovered,
      reconnectNoticeMs: RECONNECT_NOTICE_MS,
    })
    restartFeed = () => feed.restart()
    const startTimer = () => {
      if (timer !== undefined || stopped) return
      timer = setInterval(read, CATCH_UP_MS)
    }
    const stopTimer = () => {
      if (timer === undefined) return
      clearInterval(timer)
      timer = undefined
    }
    const onVisibility = () => {
      if (stopped) return
      if (document.hidden) stopTimer()
      else {
        read()
        startTimer()
      }
    }
    read()
    const stopUpdates = updateCtrl.start()
    const stopAccountExternal = accountBridge.subscribeExternal()
    void accountBridge.refresh()
    const stopBotCompletions = watchBotCompletions({
      roster,
      sessions,
      statuses: status,
      unread: botCompletions,
      ui,
      onReconcile: sessionStore.onOutlineReconcile,
    })
    const stopInboxReads = watchInboxReads({ roster, sessions, statuses: status, ui, actions })
    const stopTakeoverNotice = chat.on(event => {
      if (event === 'team-lock-takeover' && roster.getSnapshot().ready) {
        actions.notice(t('This window now saves changes to the team.'))
      }
    })
    const stopDocumentPreview = chat.on((event, target) => {
      if (event !== 'workspace-document-preview' || typeof target?.sessionId !== 'string' || target.sessionId === ''
        || shown.getSnapshot() !== target.sessionId || surface.getSnapshot().mode !== 'bot'
        || typeof target?.path !== 'string' || target.path === '' || typeof target.root !== 'string' || target.root === '') return
      actions.openFile(target)
    })
    const stopFeed = feed.start()
    const stopApprovalNotices = noticeApprovals({
      work,
      roster,
      shownSession: () => shown.getSnapshot(),
      chatCovered: () => {
        const snap = ui.getSnapshot()
        return Boolean(snap.settings || snap.memory || isCovered(snap))
      },
      openSession: (id) => {
        actions.closeSettings()
        actions.closeMemory()
        actions.openSession(id)
      },
    })
    const stopBrowsers = browserCtrl.start()
    const blockingQuestionKey = (entry) => {
      const token = entry?.callId !== undefined && entry?.callId !== null && entry?.callId !== ''
        ? entry.callId
        : entry?.id
      if (token === undefined || token === null || token === '') return ''
      return typeof entry?.sessionId === 'string' && entry.sessionId !== ''
        ? `${entry.sessionId}:${token}`
        : String(token)
    }
    const reconcileBlockingQuestions = () => {
      // Never falsely rescue in-progress Classic question text while the live feed is disconnected.
      if ((connection.getSnapshot()?.status ?? 'connected') !== 'connected') return
      const list = userQuestions.getSnapshot()
      const statusMap = new Map()
      for (const item of Array.isArray(list) ? list : []) {
        if (!item?.sessionId) continue
        if (item.kind === 'plan-review') {
          if (!statusMap.has(item.sessionId)) {
            statusMap.set(item.sessionId, { pendingInteraction: { kind: 'plan-review', id: blockingQuestionKey(item) } })
          }
          continue
        }
        statusMap.set(item.sessionId, { pendingInteraction: { kind: 'question', id: blockingQuestionKey(item) } })
      }
      questionDrafts.reconcileBlocking(statusMap, roster.getSnapshot())
    }
    const cleanups = [
      slots.subscribe(MAIN_PANEL_SLOT, navigationHistory.scheduleSync),
      ...(typeof window !== 'undefined' && typeof document !== 'undefined' ? [startAgentReading()] : []),
      startComputerBridge({
        call,
        store,
        onStop: (botId, all) => actions.computerStop(botId, all),
        onAllowForeground: botId => actions.computerAllowForeground(botId),
      }),
      installFrameSync(),
      retainResizeListener(),
      shown.subscribe(() => {
        const id = shown.getSnapshot()
        const snap = roster.getSnapshot()
        const remembered = snap.agentOf?.[id] !== undefined ? id : conversationFor(snap, id)?.id ?? ownerOfSession(snap, id)?.id
        try {
          if (remembered) globalThis.sessionStorage?.setItem(SESSION_STORAGE.desktopSession, remembered)
          else globalThis.sessionStorage?.removeItem(SESSION_STORAGE.desktopSession)
        } catch { /* storage unavailable */ }
      }),
      roster.subscribe(() => { questionDrafts.reconcileRoster(roster.getSnapshot()) }),
      userQuestions.subscribe(reconcileBlockingQuestions),
      status.subscribe(reconcileBlockingQuestions),
      store.attachWindowListeners(globalThis.window),
    ]
    if (typeof document === 'undefined' || !document.hidden) startTimer()
    if (typeof document?.addEventListener === 'function') document.addEventListener('visibilitychange', onVisibility)
    return () => {
      stopped = true
      stopUpdates()
      stopAccountExternal()
      restartFeed = () => {}
      stopBotCompletions()
      stopInboxReads()
      resetPull()
      stopFeed()
      stopTakeoverNotice()
      stopDocumentPreview()
      stopApprovalNotices()
      stopBrowsers()
      for (const cleanup of cleanups) cleanup()
      stopTimer()
      if (typeof document?.removeEventListener === 'function') document.removeEventListener('visibilitychange', onVisibility)
    }
  }

  const hooks = {
    useRoster: createSourceHook(roster),
    useUi: createSourceHook(ui),
    useActivity: createSourceHook(activity),
    useWork: createSourceHook(work),
    useUserQuestions: createSourceHook(userQuestions),
    useSessionQueues: createSourceHook(sessionQueues),
    useMemoryNews: createSourceHook(memoryNews),
    useLive: createSourceHook(live),
    useCards: createSourceHook(cards),
    useHeldCards: createSourceHook(heldCards),
    useRescuedDrafts: createSourceHook(questionDrafts.rescued),
    useTurnClock: createSourceHook(turnClock),
    useUpdate: createSourceHook(update),
    useConnection: createSourceHook(connection),
    useRegistry: createSourceHook(registry),
    useComputer: createSourceHook(computer),
    useBrowserHolds: createSourceHook(browserHolds),
    useBrowserPages: createSourceHook(browserPages),
    useBrowserTabs: createSourceHook(browserTabs),
    useBotCompletions: createSourceHook(botCompletions),
    useSessions: createSourceHook(sessions),
    useSessionStatus: createSourceHook(status),
    usePendingInteractions: createSourceHook(status),
    useFrame: createSourceHook(withResizeTracking(frame)),
    useSidebarPref: createSourceHook(withResizeTracking(effectiveSidebarPref)),
    useSessionRetainInfo(id, selector) {
      return useSelect(sessions, list => selector(list.byId[id]))
    },
    useLayout: createSourceHook(layout),
    useSurface: createSourceHook(surface),
    useShown: createSourceHook(shown),
    useNavigationHistory: createSourceHook(navigationHistory),
  }
  // The Session one view shows, as DSH hands it to a view: what was just sent there.
  const sessionHook = (sessionId) => {
    let hook = sessionHooks.get(sessionId)
    if (hook === undefined) {
      let lastPending = EMPTY_PENDING
      let lastSlice = { pendingSubmissions: EMPTY_PENDING }
      const useSent = createSourceHook(sent)
      hook = function useSession(selector) {
        return useSent((state) => {
          const pending = state[sessionId] ?? EMPTY_PENDING
          if (pending !== lastPending) {
            lastPending = pending
            lastSlice = { pendingSubmissions: pending }
          }
          return selector(lastSlice)
        })
      }
      sessionHooks.set(sessionId, hook)
    }
    return hook
  }
  const snapshots = {
    roster: () => roster.getSnapshot(),
    sessions: () => sessions.getSnapshot(),
    ui: () => ui.getSnapshot(),
    shown: () => shown.getSnapshot(),
    surface: () => surface.getSnapshot(),
    status: () => status.getSnapshot(),
    connection: () => connection.getSnapshot(),
    browserTabs: () => browserTabs.getSnapshot(),
  }
  return { actions, hooks, snapshots, sessionHook, chat, start, attachDshSessionServices, classic: { ...classic, actions } }
}
