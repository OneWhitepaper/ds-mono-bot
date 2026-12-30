// Lightweight workspace tab & plugin menu builders split out of right-panel.js so
// App never parses right-panel.js / file-preview.js / changes-review.js during cold start.
import { t } from '../../../ds-bot/src/client/i18n.js'
import { DiffIcon, FileIcon, FolderIcon, HomeIcon, SearchIcon, SideIcon, TerminalIcon } from '../../../ds-bot/src/client/icons.js'
import { SubagentRobotIcon } from './agent-subagents-model.js'
import { summaryText } from './agent-summary-copy.js'
import { resolvePluginTabs } from './side-apps.js'

export function buildWorkspacePluginMenuItems(pluginEntries = [], onOpen = null, { hasSubjectDetails = true } = {}) {
  const plugins = resolvePluginTabs(pluginEntries)
  return plugins.filter(plugin => !plugin.files && (!plugin.teamOnly || hasSubjectDetails)).map(plugin => ({
    key: plugin.id,
    icon: plugin.icon,
    label: plugin.label,
    onPick: () => { onOpen?.(plugin.id) },
  }))
}

function isPreviewTabId(id) {
  return id === 'preview' || (typeof id === 'string' && id.startsWith('preview:'))
}

function openTabIds(panel) {
  if (!panel || typeof panel !== 'object') return []
  if (Array.isArray(panel.tabs)) return panel.tabs.filter(id => typeof id === 'string' && id !== '')
  return typeof panel.tab === 'string' && panel.tab !== '' ? [panel.tab] : []
}

function resolveOpenPreviews(panel) {
  const out = []
  const seen = new Set()
  const previews = panel?.previews && typeof panel.previews === 'object' ? panel.previews : null
  for (const id of openTabIds(panel)) {
    if (seen.has(id) || !isPreviewTabId(id)) continue
    const entry = previews?.[id]
    if (entry && typeof entry.path === 'string' && entry.path !== '') {
      seen.add(id)
      out.push({
        id,
        path: entry.path,
        line: entry.line ?? null,
        sessionId: entry.sessionId ?? null,
        botId: entry.botId ?? null,
        root: entry.root ?? null,
        fallback: typeof entry.fallback === 'function' ? entry.fallback : null,
      })
    } else if (id === 'preview' && typeof panel?.file === 'string' && panel.file !== '') {
      seen.add(id)
      out.push({
        id: 'preview',
        path: panel.file,
        line: panel.fileLine ?? null,
        sessionId: panel.fileSessionId ?? null,
        root: panel.fileRoot ?? null,
        fallback: typeof panel.fileFallback === 'function' ? panel.fileFallback : null,
      })
    }
  }
  return out
}

function previewBaseName(filePath) {
  return String(filePath).split(/[\\/]/).filter(Boolean).at(-1) || t('Preview')
}

function previewDisambiguatedLabel(filePath) {
  const parts = String(filePath).split(/[\\/]/).filter(Boolean)
  if (parts.length <= 1) return parts[0] || t('Preview')
  return parts.slice(-2).join('/')
}

export function buildWorkspaceTabs(panel, pluginEntries = [], { hasSubjectDetails = true } = {}) {
  const plugins = resolvePluginTabs(pluginEntries).filter(plugin => !plugin.teamOnly || hasSubjectDetails)
  const pluginById = new Map(plugins.map(tab => [tab.id, tab]))
  const previewEntries = resolveOpenPreviews(panel)
  const previewById = new Map(previewEntries.map(entry => [entry.id, entry]))
  const nameCounts = new Map()
  for (const entry of previewEntries) {
    const base = previewBaseName(entry.path)
    nameCounts.set(base, (nameCounts.get(base) ?? 0) + 1)
  }
  const collapses = id => panel.peek === id || (panel.tabs?.length === 1 && panel.collapsedPreviewTabs?.includes(id) === true)
  const tabs = []
  const seen = new Set()
  for (const id of openTabIds(panel)) {
    if (seen.has(id)) continue
    if (id === 'start') {
      seen.add(id)
      tabs.push({ id, label: t('Start page'), icon: HomeIcon, closable: true })
    } else if (id === 'files') {
      seen.add(id)
      tabs.push({ id: 'files', label: t('Files'), icon: FolderIcon, closable: true })
    } else if (previewById.has(id)) {
      seen.add(id)
      const entry = previewById.get(id)
      const base = previewBaseName(entry.path)
      const label = (nameCounts.get(base) ?? 0) > 1 ? previewDisambiguatedLabel(entry.path) : base
      tabs.push({ id, label, title: entry.path, icon: FileIcon, closable: true, ...(collapses(id) ? { collapses: true } : {}) })
    } else if (id === 'changes' && panel?.changes) {
      seen.add(id)
      tabs.push({ id: 'changes', label: t('Changes'), icon: DiffIcon, closable: true })
    } else if (id === 'forge') {
      seen.add(id)
      tabs.push({ id, label: t('Change requests and worktrees'), icon: DiffIcon, closable: true })
    } else if (id === 'terminal') {
      seen.add(id)
      tabs.push({ id: 'terminal', label: t('Terminal'), icon: TerminalIcon, closable: true })
    } else if (id === 'trajectory' && panel?.trace?.sessionId) {
      seen.add(id)
      tabs.push({ id, label: t('Trajectory'), icon: SearchIcon, closable: true })
    } else if (id === 'agent-subagents' && panel?.agentSubagents?.sessionId) {
      seen.add(id)
      tabs.push({ id, label: summaryText('Session subagents'), icon: SubagentRobotIcon, closable: true })
    } else if (id.startsWith('agent-side:') && panel?.sideChats?.[id]?.id) {
      const label = panel.sideChats[id].title || t('Side chat')
      seen.add(id)
      tabs.push({ id, label, title: label, icon: SideIcon, closable: true })
    } else if (pluginById.has(id)) {
      seen.add(id)
      const plugin = pluginById.get(id)
      if (!plugin.files) tabs.push({ id: plugin.id, label: plugin.label, icon: plugin.icon, closable: true, width: plugin.width })
    }
  }
  return tabs
}
