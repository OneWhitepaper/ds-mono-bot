import { STORAGE } from '../../../ds-bot/src/client/storage.js'

// Unified right sidebar workspace state: coexists with Bot/Group details, browser, side
// chats, and tasks inside one shared `BotPanel` strip.
const WORKSPACE_TABS_STORAGE_KEY = STORAGE.workspaceTabs
const MAX_SAVED_WORKSPACE_SESSIONS = 30
const EMPTY_RIGHT_PANEL = { tabs: [], tab: 'files', previews: {}, collapsedPreviewTabs: [], peek: null, peekFrom: null, file: null, fileLine: null, fileEndLine: null, fileSessionId: null, fileBotId: null, fileRoot: null, fileResolvedRoot: null, fileFallback: null, revealDir: null, revealNonce: 0, changes: null, trace: null, agentSubagents: null, terminalNonce: 0 }
export const isPreviewTabId = id => id === 'preview' || (typeof id === 'string' && id.startsWith('preview:'))

export const normalizePreviewPosix = (raw) => {
  if (typeof raw !== 'string' || raw === '') return ''
  const isUnc = raw.startsWith('\\\\') || raw.startsWith('//')
  let s = raw.replace(/\\/g, '/')
  let prefix = ''
  if (isUnc) {
    prefix = '//'
    s = s.replace(/^\/+/, '')
  } else if (/^[A-Za-z]:\//.test(s)) {
    prefix = `${s[0].toLowerCase()}:/`
    s = s.slice(3)
  } else if (s.startsWith('/')) {
    prefix = '/'
    s = s.slice(1)
  }
  const out = []
  for (const part of s.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (out.length > 0 && out.at(-1) !== '..') out.pop()
      else if (!prefix) out.push('..')
    } else {
      out.push(part)
    }
  }
  return prefix + out.join('/')
}

export const canonicalPreviewPath = (target, root = null) => {
  const normTarget = normalizePreviewPosix(target)
  if (!normTarget) return ''
  if (normTarget.startsWith('/') || /^[a-z]:\//.test(normTarget)) return normTarget
  const normRoot = normalizePreviewPosix(root)
  if (!normRoot) return normTarget
  return normalizePreviewPosix(`${normRoot}/${normTarget}`)
}

export const previewTabIdFor = (path, sessionId, root, { forceScope = false } = {}) => {
  const canon = canonicalPreviewPath(path, root)
  if (!forceScope && (canon.startsWith('/') || /^[a-z]:\//.test(canon))) return `preview:${canon}`
  return `preview:${sessionId ?? ''}:${root ?? ''}:${canon || path}`
}

export const syncActivePreviewFields = (panel) => {
  const activePreview = isPreviewTabId(panel.tab) ? (panel.previews?.[panel.tab] ?? null) : null
  if (activePreview) {
    return {
      ...panel,
      file: activePreview.path,
      fileLine: activePreview.line ?? null,
      fileEndLine: activePreview.endLine ?? null,
      fileSessionId: activePreview.sessionId ?? null,
      fileBotId: activePreview.botId ?? null,
      fileRoot: activePreview.root ?? null,
      fileResolvedRoot: activePreview.resolvedRoot ?? null,
      fileFallback: activePreview.fallback ?? null,
    }
  }
  const firstPreviewId = panel.tabs.find(id => isPreviewTabId(id) && panel.previews?.[id])
  const fallbackPreview = firstPreviewId ? panel.previews[firstPreviewId] : null
  return {
    ...panel,
    file: fallbackPreview?.path ?? null,
    fileLine: fallbackPreview?.line ?? null,
    fileEndLine: fallbackPreview?.endLine ?? null,
    fileSessionId: fallbackPreview?.sessionId ?? null,
    fileBotId: fallbackPreview?.botId ?? null,
    fileRoot: fallbackPreview?.root ?? null,
    fileResolvedRoot: fallbackPreview?.resolvedRoot ?? null,
    fileFallback: fallbackPreview?.fallback ?? null,
  }
}

export const normalizeRightPanel = (prev) => {
  if (!prev || typeof prev !== 'object') return { ...EMPTY_RIGHT_PANEL, tabs: [], previews: {} }
  const tabs = Array.isArray(prev.tabs)
    ? prev.tabs.filter(id => typeof id === 'string' && id !== '')
    : (typeof prev.tab === 'string' && prev.tab !== '' ? [prev.tab] : [])
  const previews = prev.previews && typeof prev.previews === 'object' ? { ...prev.previews } : {}
  if (tabs.includes('preview') && prev.file && !previews.preview) {
    previews.preview = {
      id: 'preview',
      path: prev.file,
      line: prev.fileLine ?? null,
      endLine: prev.fileEndLine ?? null,
      sessionId: prev.fileSessionId ?? null,
      botId: prev.fileBotId ?? null,
      root: prev.fileRoot ?? null,
      resolvedRoot: prev.fileResolvedRoot ?? null,
      fallback: prev.fileFallback ?? null,
    }
  }
  return { ...EMPTY_RIGHT_PANEL, ...prev, tabs, previews }
}

const pruneStaleWorkspace = (prev) => {
  if (!prev) return null
  const normalized = normalizeRightPanel(prev)
  const keptTabs = normalized.tabs.filter(id => !isPreviewTabId(id) && id !== 'changes' && id !== 'trajectory' && id !== 'agent-subagents' && !id.startsWith('agent-side:'))
  if (keptTabs.length === 0) return null
  const nextTab = keptTabs.includes(normalized.tab) ? normalized.tab : keptTabs[keptTabs.length - 1]
  const hadPreviews = Object.keys(normalized.previews).length > 0
  const changed = keptTabs.length !== normalized.tabs.length
    || nextTab !== prev.tab
    || hadPreviews
    || prev.file !== null
    || prev.fileLine !== null
    || prev.fileEndLine !== null
    || prev.fileSessionId !== null
    || prev.fileBotId !== null
    || prev.fileRoot !== null
    || prev.fileResolvedRoot !== null
    || prev.revealDir !== null
    || prev.changes !== null
    || prev.peek !== null
    || prev.peekFrom !== null
  if (!changed) return prev
  return {
    ...normalized,
    tabs: keptTabs,
    tab: nextTab,
    previews: {},
    collapsedPreviewTabs: [],
    peek: null,
    peekFrom: null,
    file: null,
    fileLine: null,
    fileEndLine: null,
    fileSessionId: null,
    fileBotId: null,
    fileRoot: null,
    fileResolvedRoot: null,
    fileFallback: null,
    revealDir: null,
    changes: null,
    trace: null,
    agentSubagents: null,
    sideChats: {},
    openedFrom: {},
  }
}

function savedPreview(id, entry) {
  if (!isPreviewTabId(id) || id.startsWith('preview:doc:') || entry?.virtual === true) return null
  if (typeof entry?.path !== 'string' || entry.path === '') return null
  return {
    id,
    path: entry.path,
    line: Number.isInteger(entry.line) && entry.line > 0 ? entry.line : null,
    endLine: Number.isInteger(entry.endLine) && entry.endLine > 0 ? entry.endLine : null,
    lineNonce: 0,
    sessionId: typeof entry.sessionId === 'string' && entry.sessionId !== '' ? entry.sessionId : null,
    botId: typeof entry.botId === 'string' && entry.botId !== '' ? entry.botId : null,
    root: typeof entry.root === 'string' && entry.root !== '' ? entry.root : null,
    resolvedRoot: typeof entry.resolvedRoot === 'string' && entry.resolvedRoot !== '' ? entry.resolvedRoot : null,
    fallback: null,
  }
}

const loadSavedWorkspaceMap = () => {
  const out = new Map()
  try {
    const raw = globalThis.localStorage?.getItem(WORKSPACE_TABS_STORAGE_KEY)
    if (!raw) return out
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out
    for (const [key, entry] of Object.entries(parsed)) {
      if (!key || !entry || typeof entry !== 'object') continue
      const previews = {}
      for (const [pid, meta] of Object.entries(entry.previews ?? {})) {
        const preview = savedPreview(pid, meta)
        if (preview) previews[pid] = preview
      }
      const previewTabs = Array.isArray(entry.tabs)
        ? entry.tabs.filter(id => typeof id === 'string' && isPreviewTabId(id) && Boolean(previews[id]))
        : Object.keys(previews)
      if (previewTabs.length === 0) continue
      out.set(key, {
        tabs: previewTabs,
        tab: typeof entry.tab === 'string' && entry.tab !== '' ? entry.tab : null,
        previews,
      })
    }
  } catch { /* ignore storage errors */ }
  return out
}

export function createWorkspaceHistory(roster) {
  const savedWorkspaceBySession = loadSavedWorkspaceMap()
  const persistSavedWorkspaceMap = () => {
    try {
      globalThis.localStorage?.setItem(WORKSPACE_TABS_STORAGE_KEY, JSON.stringify(Object.fromEntries(savedWorkspaceBySession)))
    } catch { /* ignore storage errors */ }
  }
  const workspaceScopeKey = (sid) => {
    if (!sid || typeof sid !== 'string') return ''
    const snap = roster.getSnapshot?.()
    return snap?.byId?.[sid]?.id ?? snap?.roomsById?.[sid]?.id ?? sid
  }
  const saveSessionWorkspace = (sid, panel) => {
    const key = workspaceScopeKey(sid)
    if (!key) return
    if (!panel) {
      if (savedWorkspaceBySession.delete(key)) persistSavedWorkspaceMap()
      return
    }
    const normalized = normalizeRightPanel(panel)
    const previews = {}
    for (const id of normalized.tabs) {
      const preview = savedPreview(id, normalized.previews?.[id])
      if (preview) previews[id] = preview
    }
    const previewTabs = normalized.tabs.filter(id => isPreviewTabId(id) && Boolean(previews[id]))
    if (previewTabs.length === 0) {
      if (savedWorkspaceBySession.delete(key)) persistSavedWorkspaceMap()
      return
    }
    savedWorkspaceBySession.delete(key)
    savedWorkspaceBySession.set(key, {
      tabs: previewTabs,
      tab: normalized.tab && normalized.tab !== 'changes' ? normalized.tab : null,
      previews,
    })
    while (savedWorkspaceBySession.size > MAX_SAVED_WORKSPACE_SESSIONS) {
      const oldest = savedWorkspaceBySession.keys().next().value
      if (oldest === undefined) break
      savedWorkspaceBySession.delete(oldest)
    }
    persistSavedWorkspaceMap()
  }
  const switchWorkspaceForSession = (prevSid, nextSid, currentPanel, panelOpen = Boolean(currentPanel)) => {
    if (prevSid && currentPanel) saveSessionWorkspace(prevSid, currentPanel)
    const pruned = pruneStaleWorkspace(currentPanel)
    const nextKey = workspaceScopeKey(nextSid)
    const saved = nextKey ? savedWorkspaceBySession.get(nextKey) : null
    if (!saved || saved.tabs.length === 0) return pruned
    // Only restore saved preview tabs when the right panel is open; if the panel
    // was completely closed, keep it closed until reopened.
    if (!panelOpen && !currentPanel) return null
    const baseTabs = pruned?.tabs ?? []
    const mergedTabs = [...baseTabs]
    for (const id of saved.tabs) {
      if (!mergedTabs.includes(id)) mergedTabs.push(id)
    }
    const restoredPreviews = { ...saved.previews }
    const activeTab = saved.tab && mergedTabs.includes(saved.tab)
      ? saved.tab
      : (pruned?.tab && mergedTabs.includes(pruned.tab) ? pruned.tab : mergedTabs[mergedTabs.length - 1])
    return syncActivePreviewFields({
      ...(pruned ?? EMPTY_RIGHT_PANEL),
      tabs: mergedTabs,
      tab: activeTab,
      previews: restoredPreviews,
      collapsedPreviewTabs: [],
      peek: null,
      peekFrom: null,
      openedFrom: {},
      revealDir: null,
      changes: null,
    })
  }

  return { saveSessionWorkspace, switchWorkspaceForSession }
}
