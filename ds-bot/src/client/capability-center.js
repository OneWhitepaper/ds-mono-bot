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

const TABS = [['skill', 'Skills'], ['mcp', 'MCP servers'], ['pack', 'Packs'], ['workflow', 'Workflows']]
const ORIGINS = { user: 'User created', learned: 'Bot learned', workspace: 'Workspace', plugin: 'Plugin provided', bundled: 'Built in', builtin: 'Built in' }
const OWNERS = { capability: 'Shared library', plugin: 'Plugin', 'native-mcp': 'Global MCP', skill: 'Skill catalog', installed: 'Managed installation' }
const STATUSES = { ready: 'Ready', configured: 'Configured', disabled: 'Disabled', unavailable: 'Unavailable', unknown: 'Not checked', catalog: 'In catalog', 'needs-approval': 'Needs approval', error: 'Connection failed', failed: 'Connection failed', 'waiting-credentials': 'Waiting for credentials', 'waiting-authorization': 'Authorization required', closed: 'Connection closed', connecting: 'Connecting…', reconnecting: 'Reconnecting…', installed: 'Installed', connected: 'Connected', discovered: 'Discovered', 'restart-required': 'Restart required' }
const messageOf = error => error?.message ?? t('Request failed')
const blankDraft = kind => ({ name: '', kind, description: '', transport: 'stdio', command: '', argsText: '', envText: '{}', url: '', headersText: '{}', content: '', items: [] })
const sourceName = item => item.sourceId ?? item.name
const nativeCommand = config => Boolean(config?.command || config?.type === 'stdio' || config?.transport === 'stdio')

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

export function CapabilityCenter({ roster, actions, sessionId = null }) {
  const localText = useLocalText()
  const workflowsOn = workflowsEnabled(roster.prefs)
  const installRevision = roster.capabilityInstallRevision
  const [contextId, setContextId] = useState(sessionId ?? '')
  const [selectedTab, setTab] = useState('skill')
  const tab = !workflowsOn && selectedTab === 'workflow' ? 'skill' : selectedTab
  const [installOpen, setInstallOpen] = useState(false)
  const [skillChoice, setSkillChoice] = useState(false)
  const [initialWorkflow, setInitialWorkflow] = useState(false)
  const [query, setQuery] = useState('')
  const [snapshot, setSnapshot] = useState(null)
  const [listError, setListError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [selectedId, setSelectedId] = useState('')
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
  const active = useRef(true)
  const scope = useRef(contextId)
  const epoch = useRef(0)
  const busyRef = useRef(false)
  const draftGeneration = useRef(0)
  const request = useRef(0)
  const detailRequest = useRef(0)
  const readOnly = Boolean(roster.readOnly)
  const choiceOpen = skillChoice && tab === 'skill' && !readOnly
  const [choiceShown, choiceLeaving] = useLinger(choiceOpen, 160)
  const readOnlyRef = useRef(readOnly)
  if (scope.current !== contextId) {
    scope.current = contextId
    epoch.current++
    busyRef.current = false
    draftGeneration.current++
  }
  readOnlyRef.current = readOnly
  useEffect(() => { if (readOnly) setSkillChoice(false) }, [readOnly])
  useEffect(() => { if (!workflowsOn) setTab(current => current === 'workflow' ? 'skill' : current) }, [workflowsOn])
  useEffect(() => { active.current = true; return () => { active.current = false; epoch.current++; request.current++; detailRequest.current++ } }, [])
  useEffect(() => {
    setContextId(sessionId ?? '')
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
    api.call('capability-center-list', contextId ? { sessionId: contextId } : {}, controller.signal).then(value => {
      if (active.current && request.current === generation && scope.current === contextId) setSnapshot({ ...value, requestedContext: contextId })
    }, error => {
      if (active.current && request.current === generation && scope.current === contextId && error?.name !== 'AbortError') setListError(messageOf(error))
    })
    return () => { controller.abort(); request.current++ }
  }, [contextId, refresh, installRevision])
  useEffect(() => {
    const generation = ++detailRequest.current
    if (!selectedId) return undefined
    const controller = new AbortController()
    setDetail(null)
    setDetailError('')
    api.call('capability-center-read', { id: selectedId, ...(contextId ? { sessionId: contextId } : {}) }, controller.signal).then(value => {
      if (active.current && detailRequest.current === generation && scope.current === contextId) setDetail({ ...value, requestedContext: contextId })
    }, error => {
      if (active.current && detailRequest.current === generation && scope.current === contextId && error?.name !== 'AbortError') setDetailError(messageOf(error))
    })
    return () => { controller.abort(); detailRequest.current++ }
  }, [selectedId, contextId, refresh, installRevision])
  useEffect(() => {
    if (!confirming) return undefined
    const timeout = setTimeout(() => setConfirming(''), 4000)
    return () => clearTimeout(timeout)
  }, [confirming])

  const current = snapshot?.requestedContext === contextId ? snapshot : null
  const currentContext = current?.currentContext
  const contexts = snapshot?.contexts ?? []
  const library = roster.capabilities ?? []
  const selected = detail?.id === selectedId && detail.requestedContext === contextId ? detail : null
  const search = query.trim().toLowerCase()
  const items = (current?.items ?? []).filter(item => (item.kind === tab || (tab === 'pack' && item.kind === 'plugin' && item.owner === 'installed')) && (!search || [item.name, item.description, item.origin, item.owner, item.source, ORIGINS[item.origin], OWNERS[item.owner], item.scopeLabel, item.reason].some(value => String(value ?? '').toLowerCase().includes(search))))
  const selectContext = value => {
    setContextId(value)
    setSelectedId('')
    setDraft(null)
    setNativeDraft(null)
    setConfirming('')
    setOperationError('')
    setOperationNote('')
    setBusy(false)
    setDiagnostic(null)
    setSkillChoice(false)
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
    setTab('workflow')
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
    if (active.current && epoch.current === editorEpoch && draftGeneration.current === editorGeneration) setDraft(null)
  }
  const bot = currentContext?.kind === 'bot' ? roster.byId?.[currentContext.botId] ?? roster.bots?.find(value => value.id === currentContext.botId) : null
  const mode = selected?.directMode ?? (bot?.capabilities?.includes(sourceName(selected ?? {})) ? 'always' : bot?.packs?.includes(sourceName(selected ?? {})) ? 'catalog' : 'off')
  const sharedActions = {
    ...actions,
    saveCapability: async payload => {
      if (readOnlyRef.current) throw new Error(t('This library is read-only.'))
      await actions.saveCapability(payload)
      if (active.current && epoch.current === editorEpoch) setRefresh(value => value + 1)
    },
  }

  const refreshInstalled = () => setRefresh(value => value + 1)
  const isInstalledPlugin = selected?.owner === 'installed' && selected.kind === 'plugin'
  return h('section', { className: 'bt-set-section bt-cap-center' },
    h('div', { className: 'bt-cap-context' },
      h('span', { className: 'bt-set-hint' }, t('Current context')),
      h(SelectMenu, { 'aria-label': t('Current context'), value: contextId, options: [{ value: '', label: t('Library overview') }, ...contexts.map(value => ({ value: value.sessionId, label: value.label }))], onChange: selectContext }),
      h('span', { className: 'bt-set-hint' }, contextId ? t('Availability for the selected conversation.') : t('Select a conversation to check its available capabilities.'))),
    h('div', { className: 'bt-cap-tabs', role: 'group', 'aria-label': t('Capability types') }, TABS.filter(([kind]) => workflowsOn || kind !== 'workflow').map(([kind, label]) => h('button', { key: kind, type: 'button', className: 'bt-soft bt-soft-sm', 'aria-pressed': tab === kind, onClick: () => { setTab(kind); setSelectedId(''); setDraft(null); setNativeDraft(null); setSkillChoice(false); setInitialWorkflow(false) } }, kind === 'workflow' ? localText(label) : t(label)))),
    choiceShown ? h(Dialog, { open: choiceOpen, leaving: choiceLeaving, title: t('Add skill'), label: t('Add skill'), size: 'sm', portal: true, focusTrap: true, onClose: () => setSkillChoice(false) },
      h('div', { className: 'bt-workflow-card' },
        h('button', { type: 'button', className: 'bt-soft', disabled: busy || readOnly || choiceLeaving, onClick: () => createDraft('skill') }, localText('Instruction skill')),
        h('p', { className: 'bt-set-hint' }, localText('Reusable instructions for the model.')),
        h('button', { type: 'button', className: 'bt-soft', disabled: busy || readOnly || choiceLeaving || !workflowsOn, onClick: createWorkflow }, localText('Executable workflow')),
        h('p', { className: 'bt-set-hint' }, localText('Repeatable tasks with saved inputs and execution history.')),
        !workflowsOn ? h('p', { className: 'bt-set-hint', role: 'status' }, localText('Workflows are turned off. Enable them in General settings.')) : null)) : null,
    tab === 'workflow' ? h(WorkflowLibrary, { sessionId: contextId || null, roster, actions, initialCreate: initialWorkflow }) : h(Fragment, null,
    h('div', { className: 'bt-cap-toolbar' },
      h('input', { type: 'search', className: 'bt-input', value: query, 'aria-label': t('Search skills and MCP servers'), placeholder: t('Search skills and MCP servers'), onChange: event => setQuery(event.target.value) }),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => setRefresh(value => value + 1) }, t('Refresh')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', 'aria-expanded': installOpen, disabled: readOnly, onClick: () => setInstallOpen(value => !value) }, t('Install a capability')),
      !readOnly ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', 'data-tour': 'cap-add', disabled: busy, onClick: () => tab === 'skill' ? setSkillChoice(true) : createDraft(tab) }, t(tab === 'skill' ? 'Add skill' : tab === 'mcp' ? 'Add shared MCP server' : 'Add pack')) : null,
      tab === 'mcp' && current?.nativeMcpAvailable && !readOnly ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || !Number.isSafeInteger(current.nativeMcpRevision), onClick: () => editNative(null) }, t('Add global MCP server')) : null,
      tab === 'skill' && !readOnly ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => fileInput.current?.click() }, t('Import SKILL.md')) : null,
      h('input', { ref: fileInput, type: 'file', accept: '.md,text/markdown,text/plain', className: 'bt-cap-file', tabIndex: -1, 'aria-label': t('Import SKILL.md'), onChange: importSkill })),
    installOpen ? h(CapabilityInstaller, { sessionId: contextId || undefined, readOnly, onInstalled: refreshInstalled, showInstalled: false, refreshKey: installRevision }) : null,
    readOnly ? h('div', { className: 'bt-cap-notice' }, t('This library is read-only.')) : null,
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
    listError ? h('div', { className: 'bt-cap-notice', role: 'alert' }, listError, ' ', h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setRefresh(value => value + 1) }, t('Retry')))
      : !current ? h('div', { className: 'bt-set-hint', role: 'status' }, t('Loading…'))
        : h('div', { className: 'bt-set-card bt-cap-list' }, items.length ? [...items].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)).map(item => h('button', { key: item.id, type: 'button', className: 'bt-cap-row', 'data-capability-id': item.id, 'aria-expanded': selectedId === item.id, onClick: () => { setSelectedId(item.id); setOperationError(''); setConfirming('') } },
          h('span', { className: 'bt-cap-row-head' }, h('span', { className: 'bt-cap-name' }, item.name), h('span', { className: 'bt-tag' }, t(item.kind === 'mcp' ? 'MCP server' : item.kind === 'pack' ? 'Pack' : item.kind === 'plugin' ? 'DSH plugin' : 'Skill'))),
          item.description ? h('span', { className: 'bt-cap-reason' }, item.owner === 'native-mcp' ? t(item.description) : item.description) : null,
          rowMeta(item, contextId), item.botIds?.length ? h('span', { className: 'bt-cap-reason' }, t('Assigned to'), ': ', item.botIds.map(id => roster.byId?.[id]?.name ?? roster.bots?.find(bot => bot.id === id)?.name ?? id).join(', ')) : null,
          item.inheritedFrom?.length ? h('span', { className: 'bt-cap-reason' }, t('Included by packs: {names}. Change the pack assignment to remove inherited access.', { names: item.inheritedFrom.join(', ') })) : null,
          item.reason ? h('span', { className: 'bt-cap-reason' }, t(item.reason)) : null)) : h('div', { className: 'bt-set-row bt-set-hint' }, t('No capabilities match your search.'))),
    selectedId && !selected ? h('div', { className: 'bt-cap-notice', role: detailError ? 'alert' : 'status' }, detailError || t('Loading…'), detailError ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { setSelectedId(''); setDetailError('') } }, t('Close')) : null) : null,
    selected ? h('div', { className: 'bt-set-card bt-cap-detail' },
      h('div', { className: 'bt-cap-row-head' }, h('h3', null, selected.name), h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setSelectedId('') }, t('Close'))),
      rowMeta(selected, contextId),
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
        selected.owner === 'native-mcp' ? [h('button', { key: 'probe', type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly || busy, onClick: () => nativeAction('probe') }, t('Probe connection')), h('button', { key: 'restart', type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly || busy, onClick: () => nativeAction('restart') }, t('Restart server'))] : null,
        selected.owner === 'native-mcp' && selected.editable ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly || busy, onClick: () => nativeAction('toggle', { enabled: selected.enabled === false || selected.status === 'disabled' }) }, t(selected.enabled === false || selected.status === 'disabled' ? 'Enable' : 'Disable')) : null,
        selected.owner === 'capability' && selected.kind === 'mcp' && selected.status === 'needs-approval' ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly || busy, onClick: () => operate(() => actions.approveCapability(sourceName(selected))) }, t('Allow')) : null,
        selected.editable && ['capability', 'native-mcp'].includes(selected.owner) ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly || busy, onClick: () => selected.owner === 'native-mcp' ? editNative(selected) : editShared(selected) }, t('Edit')) : null,
        (isInstalledPlugin || (typeof sourceSettings === 'string' ? sourceSettings : sourceSettings?.page) === 'plugins') ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openSettings('plugins', sourceSettings?.id) }, t('Manage source')) : null,
        sourcePath && typeof navigator !== 'undefined' && navigator.clipboard?.writeText ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: async () => { try { await navigator.clipboard.writeText(sourcePath) } catch { if (active.current) setOperationError(t('Could not copy the source path.')) } } }, t('Copy source path')) : null,
        selected.removable && !isInstalledPlugin && ['capability', 'native-mcp', 'installed'].includes(selected.owner) ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-danger', disabled: readOnly || busy, onClick: deleteItem }, selected.owner === 'installed' ? t(confirming === selected.id ? 'Confirm removal' : 'Remove installation') : t(confirming === selected.id ? 'Click again to delete.' : 'Delete')) : null)) : null))
}
