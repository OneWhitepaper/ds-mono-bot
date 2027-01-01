import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import * as api from './api.js'
import { CapabilityForm } from './capability-settings.js'
import { CapabilityInstaller } from './capability-install.js'
import { t } from './i18n.js'
import { SelectMenu } from './select-menu.js'
import { WorkflowLibrary } from './workflows/index.js'
import { useLocalText } from './workflows/copy.js'
import { workflowsEnabled } from '../shared/workflows/feature.js'
import { Dialog } from './ui/dialog.js'
import { useLinger } from './motion.js'
import { CapabilityAddMenu, CapabilityPageHeader, CapabilityPageItem } from './capability-center-page.js'
import { ChevronLeftIcon, RefreshIcon } from './icons.js'
import { SearchInput } from './ui/controls.js'
import { activeAgentExecution, agentConversationId } from './sources.js'

const TABS = [['skill', 'Skills'], ['mcp', 'MCP servers'], ['pack', 'Packs'], ['workflow', 'Workflows']]
const PAGE_DESCRIPTIONS = {
  skill: 'Reuse instructions and task guidelines in conversations.',
  mcp: 'Connect external tools and services.',
  pack: 'Manage packages of skills and MCP servers.',
  workflow: 'View and manage saved workflows.',
}
const PAGE_SECTION = { skill: 'Installed', mcp: 'Configured services', pack: 'Installed packs' }
const ORIGINS = { user: 'User created', learned: 'Bot learned', workspace: 'Workspace', plugin: 'Plugin provided', bundled: 'Built in', builtin: 'Built in' }
const OWNERS = { capability: 'Shared library', plugin: 'Plugin', 'native-mcp': 'Global MCP', skill: 'Skill catalog', installed: 'Managed installation' }
const STATUSES = { ready: 'Ready', configured: 'Configured', disabled: 'Disabled', unavailable: 'Unavailable', unknown: 'Not checked', catalog: 'In catalog', 'needs-approval': 'Needs approval', error: 'Connection failed', failed: 'Connection failed', 'waiting-credentials': 'Waiting for credentials', 'waiting-authorization': 'Authorization required', closed: 'Connection closed', connecting: 'Connecting…', reconnecting: 'Reconnecting…', installed: 'Installed', connected: 'Connected', discovered: 'Discovered', 'restart-required': 'Restart required' }
const messageOf = error => error?.message ?? t('Request failed')
const blankDraft = kind => ({ name: '', kind, description: '', transport: 'stdio', command: '', argsText: '', envText: '{}', url: '', headersText: '{}', content: '', items: [] })
const sourceName = item => item.sourceId ?? item.name
const nativeCommand = config => Boolean(config?.command || config?.type === 'stdio' || config?.transport === 'stdio')
const groupOptionKey = (roomId, memberId) => `group:${JSON.stringify([roomId, memberId])}`

function roomMemberOptions(rooms, botsById) {
  return rooms.flatMap(room => (room.members ?? []).flatMap(memberId => {
    const member = botsById?.[memberId]
    if (!member) return []
    const group = { roomId: room.id, memberId }
    return [{ value: groupOptionKey(room.id, memberId), group, label: t('Group · {room} · {member}', { room: room.name, member: member.name }) }]
  }))
}

// Read only the text fields used by the editor; arbitrary YAML tags and aliases are never evaluated.
export function parseSkillFile(input) {
  const source = String(input).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  if (source.length > 1024 * 1024 || source.includes('\0')) throw new Error(t('Choose a SKILL.md file smaller than 1 MB.'))
  const metadata = {}
  let content = source
  if (/^---[ \t]*\n/.test(source)) {
    const lines = source.split('\n')
    const end = lines.findIndex((line, index) => index > 0 && /^(---|\.\.\.)[ \t]*$/.test(line))
    if (end < 0) throw new Error(t('The skill frontmatter is not closed.'))
    for (let index = 1; index < end; index++) {
      const match = /^(name|description):[ \t]*(.*)$/.exec(lines[index])
      if (!match) continue
      const [, key, raw] = match
      let value = raw.trim()
      if (/^[>|][-+]?$/.test(value)) {
        const block = []
        while (index + 1 < end && (/^\s/.test(lines[index + 1]) || lines[index + 1] === '')) block.push(lines[++index].replace(/^\s+/, ''))
        value = block.join(raw.startsWith('>') ? ' ' : '\n').trim()
      } else if (value.startsWith('"')) {
        try { value = JSON.parse(value) } catch { throw new Error(t('Skill metadata must use plain text.')) }
      } else if (value.startsWith("'")) {
        if (!value.endsWith("'")) throw new Error(t('Skill metadata must use plain text.'))
        value = value.slice(1, -1).replace(/''/g, "'")
      } else {
        if (/^[!&*[{]/.test(value)) throw new Error(t('Skill metadata must use plain text.'))
        value = value.replace(/\s+#.*$/, '')
      }
      if (typeof value !== 'string') throw new Error(t('Skill metadata must use plain text.'))
      metadata[key] = value
    }
    content = lines.slice(end + 1).join('\n').replace(/^\n/, '')
  }
  return { name: metadata.name ?? '', kind: 'skill', description: metadata.description ?? '', content }
}

function rowMeta(item, sessionId) {
  const status = !sessionId && item.status === 'ready' ? 'configured' : item.status
  return h('span', { className: 'bt-cap-meta' },
    h('span', { className: 'bt-tag' }, t(ORIGINS[item.origin] ?? 'Unknown')),
    h('span', null, t(OWNERS[item.owner] ?? 'Unknown')),
    item.scopeLabel ? h('span', null, t(item.scopeLabel)) : null,
    h('span', { className: 'bt-tag', 'data-status': status }, t(STATUSES[status] ?? 'Not checked')))
}

export function CapabilityCenter({ roster, actions, sessionId = null, currentSessionId = null,
  presentation, selectedKind, onKindChange, onManagePlugin, surfaceMode, onDismissTour = null, onLocalSubview = null }) {
  const desktop = presentation === 'desktop-center'
  const localText = useLocalText()
  const workflowsOn = workflowsEnabled(roster.prefs)
  const installRevision = roster.capabilityInstallRevision
  const [contextChoice, setContextChoice] = useState(sessionId)
  const [selectedTab, setTab] = useState('skill')
  const kind = desktop ? selectedKind ?? 'skill' : selectedTab
  const tab = !desktop && !workflowsOn && kind === 'workflow' ? 'skill' : kind
  const [installOpen, setInstallOpen] = useState(false)
  const [skillChoice, setSkillChoice] = useState(false)
  const [initialWorkflow, setInitialWorkflow] = useState(false)
  const [query, setQuery] = useState('')
  const [snapshot, setSnapshot] = useState(null)
  const contexts = snapshot?.contexts ?? []
  const currentRoom = desktop && surfaceMode !== 'agent' ? roster.roomsById?.[currentSessionId] : undefined
  const groupOptions = desktop && tab !== 'workflow' && (surfaceMode === 'bot' || currentRoom)
    ? roomMemberOptions(roster.rooms ?? (currentRoom ? [currentRoom] : []), roster.byId) : []
  const currentConversationId = agentConversationId(roster, currentSessionId)
  const defaultContext = (desktop || tab === 'workflow') && contexts.some(value => value.sessionId === currentConversationId) ? currentConversationId : ''
  const defaultGroup = currentRoom ? groupOptions.find(option => option.group.roomId === currentRoom.id) : undefined
  const explicitContext = desktop && contextChoice?.startsWith('group:') && !groupOptions.some(option => option.value === contextChoice) ? null : contextChoice
  const scopeKey = agentConversationId(roster, explicitContext ?? defaultGroup?.value ?? defaultContext)
  const groupScope = groupOptions.find(option => option.value === scopeKey)?.group
  const contextId = groupScope ? '' : scopeKey
  const roomId = groupScope?.roomId
  const memberId = groupScope?.memberId
  const [listError, setListError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [selection, setSelection] = useState(null)
  const selectedId = selection?.tab === tab && selection.scopeKey === scopeKey ? selection.id : ''
  const setSelectedId = id => setSelection(id ? { id, tab, scopeKey } : null)
  const [detail, setDetail] = useState(null)
  const [detailError, setDetailError] = useState('')
  const [draft, setDraft] = useState(null)
  const [nativeDraft, setNativeDraft] = useState(null)
  const [operationError, setOperationError] = useState('')
  const [operationNote, setOperationNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState('')
  const [diagnostic, setDiagnostic] = useState(null)
  const fileInput = useRef(null)
  const detailBack = useRef(null)
  const pageList = useRef(null)
  const returningRow = useRef('')
  const pageKind = useRef(tab)
  const active = useRef(true)
  const scope = useRef(scopeKey)
  const epoch = useRef(0)
  const busyRef = useRef(false)
  const draftGeneration = useRef(0)
  const request = useRef(0)
  const detailRequest = useRef(0)
  const groupReadOnly = groupScope !== undefined
  const readOnly = Boolean(roster.readOnly) || groupReadOnly
  const choiceOpen = skillChoice && tab === 'skill' && !readOnly
  const [choiceShown, choiceLeaving] = useLinger(choiceOpen, 160)
  const inLocalSubview = choiceOpen || installOpen || Boolean(draft || nativeDraft)
  useEffect(() => {
    if (!onLocalSubview) return undefined
    if (inLocalSubview) onDismissTour?.()
    onLocalSubview('capabilities', inLocalSubview)
    return () => onLocalSubview('capabilities', false)
  }, [inLocalSubview, onDismissTour, onLocalSubview])
  const readOnlyRef = useRef(readOnly)
  if (scope.current !== scopeKey || (desktop && pageKind.current !== tab)) {
    scope.current = scopeKey
    pageKind.current = tab
    epoch.current++
    busyRef.current = false
    draftGeneration.current++
  }
  readOnlyRef.current = readOnly
  useEffect(() => { if (readOnly) setSkillChoice(false) }, [readOnly])
  useEffect(() => { if (!workflowsOn) setTab(current => current === 'workflow' ? 'skill' : current) }, [workflowsOn])
  useEffect(() => {
    if (!desktop) return
    setSelectedId('')
    setDraft(null)
    setNativeDraft(null)
    setConfirming('')
    setOperationError('')
    setOperationNote('')
    setDiagnostic(null)
    setBusy(false)
    setSkillChoice(false)
    setInstallOpen(false)
    if (tab !== 'workflow') setInitialWorkflow(false)
    setQuery('')
  }, [desktop, tab])
  useEffect(() => {
    if (!desktop) return
    if (selectedId) detailBack.current?.focus()
    else if (returningRow.current) {
      const rows = pageList.current?.querySelectorAll('[data-capability-id]') ?? []
      Array.from(rows).find(row => row.dataset.capabilityId === returningRow.current)?.focus()
      returningRow.current = ''
    }
  }, [desktop, selectedId])
  useEffect(() => { active.current = true; return () => { active.current = false; epoch.current++; request.current++; detailRequest.current++ } }, [])
  useEffect(() => {
    setContextChoice(sessionId)
    setSelectedId('')
    setDetail(null)
    setDraft(null)
    setNativeDraft(null)
    setConfirming('')
    setOperationError('')
    setOperationNote('')
    setDiagnostic(null)
    setBusy(false)
    setSkillChoice(false)
    setInitialWorkflow(false)
  }, [sessionId])
  useEffect(() => {
    const generation = ++request.current
    const controller = new AbortController()
    setListError('')
    const endpoint = roomId ? 'capability-center-room-list' : 'capability-center-list'
    const payload = roomId ? { roomId, memberId } : contextId ? { sessionId: contextId } : {}
    api.call(endpoint, payload, controller.signal).then(value => {
      if (active.current && request.current === generation && scope.current === scopeKey) setSnapshot({ ...value, requestedContext: scopeKey })
    }, error => {
      if (active.current && request.current === generation && scope.current === scopeKey && error?.name !== 'AbortError') setListError(messageOf(error))
    })
    return () => { controller.abort(); request.current++ }
  }, [scopeKey, contextId, roomId, memberId, refresh, installRevision])
  useEffect(() => {
    const generation = ++detailRequest.current
    if (!selectedId) return undefined
    const controller = new AbortController()
    setDetail(null)
    setDetailError('')
    const endpoint = roomId ? 'capability-center-room-read' : 'capability-center-read'
    const target = roomId ? { roomId, memberId } : contextId ? { sessionId: contextId } : {}
    api.call(endpoint, { id: selectedId, ...target }, controller.signal).then(value => {
      if (active.current && detailRequest.current === generation && scope.current === scopeKey) setDetail({ ...value, requestedContext: scopeKey })
    }, error => {
      if (active.current && detailRequest.current === generation && scope.current === scopeKey && error?.name !== 'AbortError') setDetailError(messageOf(error))
    })
    return () => { controller.abort(); detailRequest.current++ }
  }, [selectedId, scopeKey, contextId, roomId, memberId, refresh, installRevision])
  useEffect(() => {
    if (!confirming) return undefined
    const timeout = setTimeout(() => setConfirming(''), 4000)
    return () => clearTimeout(timeout)
  }, [confirming])

  const current = snapshot?.requestedContext === scopeKey ? snapshot : null
  const currentContext = current?.currentContext
  const library = roster.capabilities ?? []
  const selected = detail?.id === selectedId && detail.requestedContext === scopeKey ? detail : null
  const search = query.trim().toLowerCase()
  const items = (current?.items ?? []).filter(item => (item.kind === tab || (tab === 'pack' && item.kind === 'plugin' && item.owner === 'installed')) && (!search || [item.name, item.description, item.origin, item.owner, item.source, ORIGINS[item.origin], OWNERS[item.owner], item.scopeLabel, item.reason].some(value => String(value ?? '').toLowerCase().includes(search))))
  const selectContext = value => {
    setContextChoice(value)
    setSelectedId('')
    setDraft(null)
    setNativeDraft(null)
    setConfirming('')
    setOperationError('')
    setOperationNote('')
    setBusy(false)
    setDiagnostic(null)
    setSkillChoice(false)
    if (desktop) setInstallOpen(false)
    setInitialWorkflow(false)
  }
  const operate = async (perform, { reload = true, note = '', onResult } = {}) => {
    if (readOnlyRef.current || busyRef.current) return
    const startedEpoch = epoch.current
    busyRef.current = true
    setBusy(true)
    setOperationError('')
    setOperationNote('')
    try {
      const result = await perform()
      if (active.current && epoch.current === startedEpoch) {
        if (reload) setRefresh(value => value + 1)
        if (note) setOperationNote(note)
        onResult?.(result)
      }
      return result
    } catch (error) {
      if (active.current && epoch.current === startedEpoch) setOperationError(messageOf(error))
    } finally {
      if (active.current && epoch.current === startedEpoch) { busyRef.current = false; setBusy(false) }
    }
  }
  const nativeAction = (action, extra = {}) => operate(() => api.call(`capability-center-mcp-${action}`, { id: selected.id, ...(selected.revision !== undefined ? { expectedRevision: selected.revision } : {}), ...extra }), {
    note: action === 'restart' ? t('Server restarted') : '',
    onResult: result => {
      if (action !== 'probe') return
      const probe = result?.probe
      setDiagnostic({ id: selected.id, probe })
      if (probe?.ok === true) setOperationNote(t('Connection checked'))
      else setOperationError(probe?.message ? t(probe.message) : t('Connection failed'))
    },
  })
  const deleteItem = () => {
    if (confirming !== selected.id) { setConfirming(selected.id); return }
    setConfirming('')
    if (selected.owner === 'installed') {
      return operate(() => api.call('capability-install-remove', { id: selected.id, ...(contextId ? { sessionId: contextId } : {}) }), {
        onResult: () => { setSelectedId(''); setDetail(null) },
      })
    }
    return selected.owner === 'native-mcp' ? nativeAction('delete') : operate(() => actions.deleteCapability(sourceName(selected)))
  }
  const editShared = item => {
    const saved = library.find(value => value.name === sourceName(item))
    if (!saved) { setOperationError(t('Refresh the library before editing this item.')); return }
    draftGeneration.current++
    setDraft({ ...blankDraft(saved.kind), ...saved, originalName: saved.name, argsText: (saved.args ?? []).join('\n'), envText: JSON.stringify(saved.env ?? {}, null, 2), headersText: JSON.stringify(saved.headers ?? {}, null, 2), items: [...(saved.items ?? [])] })
    setNativeDraft(null)
  }
  const editNative = item => {
    setDraft(null)
    setNativeDraft({ name: item?.name ?? '', id: item?.id, revision: item?.revision ?? current?.nativeMcpRevision, configText: JSON.stringify(item?.config ?? { transport: 'stdio', command: '', args: [], env: {} }, null, 2), commandApproved: false })
  }
  const createDraft = kind => {
    if (readOnlyRef.current || busyRef.current) return
    setSkillChoice(false)
    draftGeneration.current++
    setDraft(blankDraft(kind))
    setNativeDraft(null)
  }
  const createWorkflow = () => {
    if (readOnlyRef.current || busyRef.current || !workflowsOn) return
    setSkillChoice(false)
    setSelectedId('')
    setDraft(null)
    setNativeDraft(null)
    setInitialWorkflow(true)
    if (desktop) onKindChange?.('workflow')
    else setTab('workflow')
  }
  const importSkill = async event => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || readOnlyRef.current) return
    const startedEpoch = epoch.current
    try {
      if (file.size > 1024 * 1024) throw new Error(t('Choose a SKILL.md file smaller than 1 MB.'))
      const imported = parseSkillFile(await file.text())
      if (!active.current || epoch.current !== startedEpoch || readOnlyRef.current) return
      draftGeneration.current++
      setDraft({ ...blankDraft('skill'), ...imported })
      setNativeDraft(null)
      setOperationError('')
      setOperationNote(t('Review the imported skill before saving. The source file is unchanged.'))
    } catch (error) {
      if (active.current && epoch.current === startedEpoch) setOperationError(messageOf(error))
    }
  }
  const saveNative = async event => {
    event.preventDefault()
    if (readOnlyRef.current || busy) return
    let config
    try {
      config = JSON.parse(nativeDraft.configText)
      if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(t('Configuration must be a JSON object.'))
      if (nativeCommand(config) && !nativeDraft.commandApproved) throw new Error(t('Allow this local command before saving.'))
    } catch (error) { setOperationError(messageOf(error)); return }
    await operate(async () => {
      await api.call('capability-center-mcp-save', { ...(nativeDraft.id ? { id: nativeDraft.id } : {}), name: nativeDraft.name.trim(), config, ...(nativeDraft.revision !== undefined ? { expectedRevision: nativeDraft.revision } : {}) })
    }, { onResult: () => setNativeDraft(null) })
  }
  const sourceSettings = selected?.manageSource
  const sourcePath = selected?.path ?? sourceSettings?.path
  const editorGeneration = draftGeneration.current
  const editorEpoch = epoch.current
  const closeEditor = () => {
    if (active.current && epoch.current === editorEpoch && draftGeneration.current === editorGeneration) {
      if (desktop) setOperationNote('')
      setDraft(null)
    }
  }
  const bot = currentContext?.kind === 'bot' ? roster.byId?.[currentContext.botId] ?? roster.bots?.find(value => value.id === currentContext.botId) : null
  const mode = selected?.directMode ?? (bot?.capabilities?.includes(sourceName(selected ?? {})) ? 'always' : bot?.packs?.includes(sourceName(selected ?? {})) ? 'catalog' : 'off')
  const sharedActions = {
    ...actions,
    saveCapability: async payload => {
      if (readOnlyRef.current) throw new Error(t('This library is read-only.'))
      await actions.saveCapability(payload)
      if (active.current && epoch.current === editorEpoch) {
        if (desktop) setOperationNote('')
        setRefresh(value => value + 1)
      }
    },
  }

  const refreshInstalled = () => setRefresh(value => value + 1)
  const selectItem = item => {
    setSelectedId(item.id)
    setOperationError('')
    setConfirming('')
    if (desktop) {
      setOperationNote('')
      setInstallOpen(false)
    }
  }
  const closeDetail = () => {
    setSelectedId('')
    if (desktop) {
      setDraft(null)
      setNativeDraft(null)
      setConfirming('')
      setOperationError('')
      setOperationNote('')
      returningRow.current = selectedId
    }
  }
  const isInstalledPlugin = selected?.owner === 'installed' && selected.kind === 'plugin'
  const overviewLabel = tab === 'workflow' ? localText('Shared workflows') : t('Library overview')
  const contextHint = contextId ? t('Availability for the selected conversation.') : tab === 'workflow'
    ? localText('Choose a conversation to view its saved workflows.') : t('Select a conversation to check its available capabilities.')
  const title = tab === 'workflow' ? localText('Workflows') : t(TABS.find(([type]) => type === tab)?.[1] ?? 'Skills')
  const pageHeader = tools => h(CapabilityPageHeader, { title, description: t(PAGE_DESCRIPTIONS[tab]), tools })
  const groupHint = current?.groupStatus === 'cold' ? t('This member’s group session is not loaded. Availability has not been checked.') : null
  const scopeHint = groupReadOnly ? groupHint ?? t('Availability for this group member. Use the library overview to manage capabilities.')
    : currentRoom && !contextId ? t(tab === 'workflow'
      ? 'Showing shared workflows. Select an Agent or private Bot conversation to use workflows.'
      : 'Showing the library overview. Select a group member to check availability.') : null
  const contextControl = h('div', { className: desktop ? 'bt-cap-page-context' : 'bt-cap-context' },
    h('span', { className: 'bt-set-hint' }, t('Current context')),
    h(SelectMenu, { 'aria-label': t('Current context'), variant: desktop ? 'compact' : 'default', value: scopeKey,
      options: [{ value: '', label: overviewLabel }, ...contexts.map(value => ({ value: value.sessionId, label: value.label })),
        ...(groupOptions.length ? [{ label: t('Groups'), options: groupOptions }] : [])], onChange: selectContext }),
    scopeHint || !desktop ? h('span', { className: 'bt-set-hint', role: desktop ? 'status' : undefined }, scopeHint ?? contextHint) : null)
  const addLabel = t(tab === 'skill' ? 'Add skill' : tab === 'mcp' ? 'Add server' : 'Add pack')
  const addOptions = [
    ...(tab === 'skill' ? [
      { label: localText('Instruction skill'), action: () => createDraft('skill') },
      { label: t('Import SKILL.md'), action: () => fileInput.current?.click() },
      ...(workflowsOn && onKindChange ? [{ label: localText('Executable workflow'), action: createWorkflow }] : []),
    ] : [
      { label: t(tab === 'mcp' ? 'Add shared MCP server' : 'Add pack'), action: () => createDraft(tab) },
      ...(tab === 'mcp' && current?.nativeMcpAvailable ? [{ label: t('Add global MCP server'), action: () => editNative(null), disabled: !Number.isSafeInteger(current.nativeMcpRevision) }] : []),
    ]),
    { label: t('Install a capability'), action: () => setInstallOpen(value => !value) },
  ]
  const pendingWorkflowContext = snapshot === null && !listError && contextChoice === null && currentSessionId
  const back = desktop && selectedId ? h('button', { ref: detailBack, type: 'button', className: 'bt-soft bt-soft-sm bt-cap-page-back', onClick: closeDetail },
    h(ChevronLeftIcon), t('Back')) : null
  const sortedItems = [...items].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
  return h('section', { className: desktop ? 'bt-cap-center bt-cap-center-page' : 'bt-set-section bt-cap-center', 'data-kind': desktop ? tab : undefined },
    desktop ? null : contextControl,
    desktop ? null : h('div', { className: 'bt-cap-tabs', role: 'group', 'aria-label': t('Capability types') }, TABS.filter(([kind]) => workflowsOn || kind !== 'workflow').map(([kind, label]) => h('button', { key: kind, type: 'button', className: 'bt-soft bt-soft-sm', 'aria-pressed': tab === kind, onClick: () => { setTab(kind); setSelectedId(''); setDraft(null); setNativeDraft(null); setSkillChoice(false); setInitialWorkflow(false) } }, kind === 'workflow' ? localText(label) : t(label)))),
    choiceShown ? h(Dialog, { open: choiceOpen, leaving: choiceLeaving, title: t('Add skill'), label: t('Add skill'), size: 'sm', portal: true, focusTrap: true, onClose: () => setSkillChoice(false) },
      h('div', { className: 'bt-workflow-card' },
        h('button', { type: 'button', className: 'bt-soft', disabled: busy || readOnly || choiceLeaving, onClick: () => createDraft('skill') }, localText('Instruction skill')),
        h('p', { className: 'bt-set-hint' }, localText('Reusable instructions for the model.')),
        h('button', { type: 'button', className: 'bt-soft', disabled: busy || readOnly || choiceLeaving || !workflowsOn, onClick: createWorkflow }, localText('Executable workflow')),
        h('p', { className: 'bt-set-hint' }, localText('Repeatable tasks with saved inputs and execution history.')),
        !workflowsOn ? h('p', { className: 'bt-set-hint', role: 'status' }, localText('Workflows are turned off. Enable them in General settings.')) : null)) : null,
    tab === 'workflow' ? (pendingWorkflowContext
      ? h(Fragment, null, desktop ? pageHeader() : null, h('p', { className: 'bt-set-hint', role: 'status' }, localText('Loading…')))
      : h(WorkflowLibrary, { sessionId: activeAgentExecution(roster, contextId) || null, roster, actions, initialCreate: initialWorkflow,
        renderHeader: desktop ? pageHeader : undefined, contextControl: desktop ? contextControl : undefined })) : h(Fragment, null,
    desktop ? selectedId ? back : pageHeader(h(Fragment, null,
      h(SearchInput, { className: 'bt-cap-page-search', value: query, onChange: setQuery, placeholder: t('Search {name}', { name: title }) }),
      h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Refresh'), title: t('Refresh'), disabled: busy, onClick: refreshInstalled }, h(RefreshIcon)),
      !readOnly ? h(CapabilityAddMenu, { label: addLabel, options: addOptions, disabled: busy }) : null)) : null,
    desktop && !selectedId ? contextControl : null,
    desktop ? h('input', { ref: fileInput, type: 'file', accept: '.md,text/markdown,text/plain', className: 'bt-cap-file', tabIndex: -1, 'aria-label': t('Import SKILL.md'), onChange: importSkill }) : h('div', { className: 'bt-cap-toolbar' },
      h('input', { type: 'search', className: 'bt-input', value: query, 'aria-label': t('Search skills and MCP servers'), placeholder: t('Search skills and MCP servers'), onChange: event => setQuery(event.target.value) }),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => setRefresh(value => value + 1) }, t('Refresh')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', 'aria-expanded': installOpen, disabled: readOnly, onClick: () => setInstallOpen(value => !value) }, t('Install a capability')),
      !readOnly ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', 'data-tour': 'cap-add', disabled: busy, onClick: () => tab === 'skill' ? setSkillChoice(true) : createDraft(tab) }, t(tab === 'skill' ? 'Add skill' : tab === 'mcp' ? 'Add shared MCP server' : 'Add pack')) : null,
      tab === 'mcp' && current?.nativeMcpAvailable && !readOnly ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || !Number.isSafeInteger(current.nativeMcpRevision), onClick: () => editNative(null) }, t('Add global MCP server')) : null,
      tab === 'skill' && !readOnly ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => fileInput.current?.click() }, t('Import SKILL.md')) : null,
      h('input', { ref: fileInput, type: 'file', accept: '.md,text/markdown,text/plain', className: 'bt-cap-file', tabIndex: -1, 'aria-label': t('Import SKILL.md'), onChange: importSkill })),
    installOpen ? h(CapabilityInstaller, { sessionId: contextId || undefined, readOnly, onInstalled: refreshInstalled, showInstalled: false, refreshKey: installRevision }) : null,
    readOnly && !groupReadOnly ? h('div', { className: 'bt-cap-notice' }, t('This library is read-only.')) : null,
    current && (current.complete === false || current.warnings?.length > 0) ? h('div', { className: 'bt-cap-notice', 'data-warning': '', role: 'status' }, current.complete === false ? t('Some capabilities could not be discovered.') : null, (current.warnings ?? []).map((warning, index) => h('div', { key: index }, t(typeof warning === 'string' ? warning : warning.message)))) : null,
    operationError ? h('div', { className: 'bt-error', role: 'alert' }, operationError) : null,
    operationNote ? h('div', { className: 'bt-cap-notice', role: 'status' }, operationNote) : null,
    draft ? h(CapabilityForm, { key: `${contextId}:${editorGeneration}`, draft, setDraft, items: library, actions: sharedActions, disabled: readOnly, requireCommandApproval: true, onClose: closeEditor }) : null,
    nativeDraft ? h('form', { className: 'bt-set-card bt-cap-native-form', onSubmit: saveNative },
      h('h3', null, t(nativeDraft.id ? 'Edit global MCP server' : 'Add global MCP server')),
      h('label', null, t('Name'), h('input', { className: 'bt-input', value: nativeDraft.name, disabled: Boolean(nativeDraft.id) || readOnly || busy, required: true, onChange: event => setNativeDraft({ ...nativeDraft, name: event.target.value }) })),
      h('label', null, t('Configuration (JSON)'), h('textarea', { className: 'bt-input bt-input-area', value: nativeDraft.configText, disabled: readOnly || busy, spellCheck: false, onChange: event => setNativeDraft({ ...nativeDraft, configText: event.target.value, commandApproved: false }) })),
      h('span', { className: 'bt-set-hint' }, t('Hidden values stay unchanged unless replaced.')),
      h('label', { className: 'bt-cap-approval' }, h('input', { type: 'checkbox', checked: nativeDraft.commandApproved, disabled: readOnly || busy, onChange: event => setNativeDraft({ ...nativeDraft, commandApproved: event.target.checked }) }), t('Allow this local command to run')),
      h('div', { className: 'bt-cap-actions' }, h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setNativeDraft(null) }, t('Cancel')), h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: readOnly || busy }, t('Save changes')))) : null,
    desktop && selectedId ? null : listError ? h('div', { className: 'bt-cap-notice', role: 'alert' }, listError, ' ', h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: refreshInstalled }, t('Retry')))
      : !current ? h('div', { className: 'bt-set-hint', role: 'status' }, t('Loading…'))
        : desktop ? h('div', { ref: pageList },
          h('h2', { className: 'bt-cap-page-section-title' }, t(PAGE_SECTION[tab])),
          sortedItems.length ? h('div', { className: 'bt-cap-page-grid' }, sortedItems.map(item => {
            const status = !scopeKey && item.status === 'ready' ? 'configured' : item.status
            return h(CapabilityPageItem, { key: item.id, item, description: item.owner === 'native-mcp' ? t(item.description ?? '') : item.description,
              status: t(STATUSES[status] ?? 'Not checked'), checked: item.kind !== 'mcp' && (status === 'ready' || (!scopeKey && ['configured', 'installed'].includes(status))),
              onClick: () => selectItem(item) })
          })) : h('p', { className: 'bt-set-hint bt-cap-page-empty' }, t('No capabilities match your search.')))
        : h('div', { className: 'bt-set-card bt-cap-list' }, sortedItems.length ? sortedItems.map(item => h('button', { key: item.id, type: 'button', className: 'bt-cap-row', 'data-capability-id': item.id, 'aria-expanded': selectedId === item.id, onClick: () => selectItem(item) },
          h('span', { className: 'bt-cap-row-head' }, h('span', { className: 'bt-cap-name' }, item.name), h('span', { className: 'bt-tag' }, t(item.kind === 'mcp' ? 'MCP server' : item.kind === 'pack' ? 'Pack' : item.kind === 'plugin' ? 'DSH plugin' : 'Skill'))),
          item.description ? h('span', { className: 'bt-cap-reason' }, item.owner === 'native-mcp' ? t(item.description) : item.description) : null,
          rowMeta(item, contextId), item.botIds?.length ? h('span', { className: 'bt-cap-reason' }, t('Assigned to'), ': ', item.botIds.map(id => roster.byId?.[id]?.name ?? roster.bots?.find(bot => bot.id === id)?.name ?? id).join(', ')) : null,
          item.inheritedFrom?.length ? h('span', { className: 'bt-cap-reason' }, t('Included by packs: {names}. Change the pack assignment to remove inherited access.', { names: item.inheritedFrom.join(', ') })) : null,
          item.reason ? h('span', { className: 'bt-cap-reason' }, t(item.reason)) : null)) : h('div', { className: 'bt-set-row bt-set-hint' }, t('No capabilities match your search.'))),
    selectedId && !selected ? h('div', { className: 'bt-cap-notice', role: detailError ? 'alert' : 'status' }, detailError || t('Loading…'), detailError && !desktop ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { closeDetail(); setDetailError('') } }, t('Close')) : null) : null,
    selected ? h('div', { className: desktop ? 'bt-cap-detail bt-cap-page-detail' : 'bt-set-card bt-cap-detail' },
      desktop ? h('h1', null, selected.name) : h('div', { className: 'bt-cap-row-head' }, h('h3', null, selected.name), h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: closeDetail }, t('Close'))),
      desktop && selected.description ? h('p', { className: 'bt-set-hint' }, selected.owner === 'native-mcp' ? t(selected.description) : selected.description) : null,
      rowMeta(selected, scopeKey),
      groupReadOnly && selected.connectionStatus ? h('div', { className: 'bt-cap-reason' },
        t('Connection status: {status}', { status: t(STATUSES[selected.connectionStatus] ?? 'Not checked') })) : null,
      selected.reason ? h('div', { className: 'bt-cap-reason' }, t(selected.reason)) : null,
      selected.inheritedFrom?.length ? h('div', { className: 'bt-cap-notice' }, t('Included by packs: {names}. Change the pack assignment to remove inherited access.', { names: selected.inheritedFrom.join(', ') })) : null,
      selected.path || (selected.owner === 'installed' && selected.source) ? h('div', { className: 'bt-cap-path' }, selected.path ?? selected.source) : null,
      selected.owner === 'installed' && selected.revision ? h('div', { className: 'bt-cap-reason' }, t('Revision: {revision}', { revision: selected.revision })) : null,
      selected.content !== undefined ? h('pre', { className: 'bt-cap-code' }, selected.content) : null,
      selected.items?.length ? h('div', { className: 'bt-cap-reason' }, t('Pack'), ': ', selected.items.join(', ')) : null,
      selected.tools ? h('div', null, h('h3', null, t('Tools')), selected.tools.length ? h('ul', { className: 'bt-cap-tools' }, selected.tools.map((tool, index) => h('li', { key: tool.name ?? index }, typeof tool === 'string' ? tool : tool.name, tool.description ? h('div', { className: 'bt-cap-reason' }, tool.description) : null))) : h('span', { className: 'bt-set-hint' }, t('No tools reported'))) : null,
      selected.config && !nativeDraft ? h('pre', { className: 'bt-cap-code' }, JSON.stringify(selected.config, null, 2)) : null,
      diagnostic?.id === selected.id && diagnostic.probe ? h('div', { className: 'bt-cap-notice', 'data-warning': diagnostic.probe.cleanupError || !diagnostic.probe.closeConfirmed ? '' : undefined },
        diagnostic.probe.cleanupError ? h('div', { role: 'alert' }, t(diagnostic.probe.cleanupError)) : !diagnostic.probe.closeConfirmed ? h('div', { role: 'alert' }, t('The diagnostic connection did not close cleanly.')) : null,
        diagnostic.probe.truncated ? h('div', null, t('Some tools were omitted.')) : null) : null,
      selected.owner === 'capability' && currentContext?.kind === 'bot' && currentContext.botId ? h('div', null,
        h('span', { className: 'bt-set-hint' }, t('Assignment for {name}', { name: currentContext.label }), ' · ', t('Direct assignment')),
        h('div', { className: 'bt-cap-actions', role: 'group', 'aria-label': t('Bot assignment') }, [['always', 'Always on'], ['catalog', 'In catalog'], ['off', 'Off']].map(([value, label]) => h('button', { key: value, type: 'button', className: 'bt-soft bt-soft-sm', 'aria-pressed': mode === value, disabled: readOnly || busy, onClick: () => operate(() => actions.setBotCapability(currentContext.botId, sourceName(selected), value !== 'off', value === 'catalog' ? 'catalog' : 'always')) }, t(label))))) : null,
      h('div', { className: 'bt-cap-actions' },
        !groupReadOnly && selected.owner === 'native-mcp' ? [h('button', { key: 'probe', type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly || busy, onClick: () => nativeAction('probe') }, t('Probe connection')), h('button', { key: 'restart', type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly || busy, onClick: () => nativeAction('restart') }, t('Restart server'))] : null,
        !groupReadOnly && selected.owner === 'native-mcp' && selected.editable ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly || busy, onClick: () => nativeAction('toggle', { enabled: selected.enabled === false || selected.status === 'disabled' }) }, t(selected.enabled === false || selected.status === 'disabled' ? 'Enable' : 'Disable')) : null,
        !groupReadOnly && selected.owner === 'capability' && selected.kind === 'mcp' && selected.status === 'needs-approval' ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly || busy, onClick: () => operate(() => actions.approveCapability(sourceName(selected))) }, t('Allow')) : null,
        !groupReadOnly && selected.editable && ['capability', 'native-mcp'].includes(selected.owner) ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly || busy, onClick: () => selected.owner === 'native-mcp' ? editNative(selected) : editShared(selected) }, t('Edit')) : null,
        (isInstalledPlugin || (typeof sourceSettings === 'string' ? sourceSettings : sourceSettings?.page) === 'plugins') ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => desktop && onManagePlugin ? onManagePlugin(sourceSettings?.id, selected.owner) : actions.openSettings('plugins', sourceSettings?.id) }, t('Manage source')) : null,
        sourcePath && typeof navigator !== 'undefined' && navigator.clipboard?.writeText ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: async () => { try { await navigator.clipboard.writeText(sourcePath) } catch { if (active.current) setOperationError(t('Could not copy the source path.')) } } }, t('Copy source path')) : null,
        !groupReadOnly && selected.removable && !isInstalledPlugin && ['capability', 'native-mcp', 'installed'].includes(selected.owner) ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-danger', disabled: readOnly || busy, onClick: deleteItem }, selected.owner === 'installed' ? t(confirming === selected.id ? 'Confirm removal' : 'Remove installation') : t(confirming === selected.id ? 'Click again to delete.' : 'Delete')) : null)) : null))
}
