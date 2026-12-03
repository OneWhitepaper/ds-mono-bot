import { createElement as h, useEffect, useRef, useState } from 'react'
import { call } from '../api.js'
import { hostText } from '../i18n.js'
import { OverlayBoundary } from '../overlay-boundary.js'
import { conversationFor } from '../sources.js'
import { WorkflowEditor, WorkflowSteps } from './editor.js'
import { inputText, inputValue, RUN_STATUS, workflowTarget } from './model.js'
import { WorkflowRun } from './run.js'
import { useWorkflowRequest } from './request.js'
import { useLocalText } from './copy.js'
import { subscribe } from './state.js'
import { workflowsEnabled } from '../../shared/workflows/feature.js'
import { WorkflowUndo } from './undo.js'

function mergeHistory(previous, incoming) {
  const rows = new Map(previous.map(row => [row.id, row]))
  const time = row => row.updatedAt ?? row.startedAt ?? 0
  const terminal = row => ['done', 'cancelled', 'failed'].includes(row.status)
  for (const row of incoming) {
    const old = rows.get(row.id)
    if (!old || time(row) > time(old) || (time(row) === time(old) && (!terminal(old) || terminal(row)))) rows.set(row.id, row)
  }
  return [...rows.values()].sort((a, b) => time(b) - time(a)).slice(0, 24)
}

function WorkflowDetail({ item, sessionId, roster, onChanged }) {
  const text = useLocalText()
  const target = workflowTarget(roster, sessionId)
  const conversation = conversationFor(roster, sessionId)
  const targetName = conversation?.title || roster.byId?.[sessionId]?.name || roster.agentsById?.[roster.agentOf?.[sessionId]]?.name || text('This conversation')
  const request = useWorkflowRequest(`${sessionId ?? ''}:${item.id}`, !target.allowed)
  const [editing, setEditing] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [editRevision, setEditRevision] = useState(item.revision)
  const [title, setTitle] = useState(item.title)
  const [confirming, setConfirming] = useState(false)
  const [inputError, setInputError] = useState('')
  const [args, setArgs] = useState(() => Object.fromEntries(Object.entries(item.workflow?.args ?? {}).map(([name, definition]) => [name, inputText(definition.default)])))
  const [run, setRun] = useState(null)
  const [history, setHistory] = useState(() => item.history ?? [])
  const [undo, setUndo] = useState(null)
  useEffect(() => {
    if (Array.isArray(item.history)) setHistory(previous => mergeHistory(previous, item.history))
  }, [item.history])
  useEffect(() => {
    setArgs(Object.fromEntries(Object.entries(item.workflow?.args ?? {}).map(([name, definition]) => [name, inputText(definition.default)])))
  }, [item.revision])
  const payload = { ...(sessionId ? { sessionId } : {}), id: item.id, revision: editing || renaming ? editRevision : item.revision }
  const active = item.status === 'active'
  const canEdit = target.allowed && item.editable !== false
  const allowed = target.allowed && active && item.runnable !== false
  const mutate = (action, values = {}) => {
    if (!canEdit) return
    void request.run(action, { ...payload, ...values }, result => { setEditing(false); setRenaming(false); setConfirming(false); setUndo(result.undo); onChanged(result) })
  }
  const updateRun = value => {
    setRun(value)
    setHistory(previous => previous.some(entry => entry.id === value.id)
      ? previous.map(entry => entry.id === value.id ? value : entry)
      : [value, ...previous])
  }
  const start = event => {
    event.preventDefault()
    if (!allowed || request.busy || ['running', 'waiting', 'needs_verification'].includes(run?.status)) return
    try {
      const inputs = Object.fromEntries(Object.entries(item.workflow.args ?? {}).map(([name, definition]) => [name, inputValue(args[name] ?? '', definition)]))
      setInputError('')
      void request.run('run', { ...payload, inputs }, updateRun)
    } catch { setInputError(text('Keep the input value type.')) }
  }
  return h('div', { className: 'bt-set-card bt-workflow-card', 'data-workflow-detail': item.id },
    h('div', { className: 'bt-workflow-step-head' }, h('h3', null, item.title), h('span', { className: 'bt-tag' }, text(item.shared ? 'Shared with other conversations' : 'Same Bot or workspace'))),
    item.workflow?.summary ? h('p', { className: 'bt-set-hint' }, item.workflow.summary) : null,
    h('p', { className: 'bt-set-hint' }, text('Run in this conversation'), ': ', sessionId ? targetName : text('Select a conversation to use workflows.')),
    target.reason ? h('p', { className: 'bt-set-hint', role: 'status' }, text(target.reason)) : null,
    item.runnableReason || item.runnable === false ? h('p', { className: 'bt-set-hint', role: 'status' }, item.runnableReason ? hostText(item.runnableReason) : text('This workflow cannot run in the selected conversation.')) : null,
    h(WorkflowSteps, { workflow: item.workflow }),
    editing ? h(WorkflowEditor, { initial: item.workflow, title: item.title, disabled: !canEdit, busy: request.busy, shared: item.shared, allowSharing: (roster.byId?.[item.source?.botId] ?? roster.byId?.[item.source?.sessionId])?.private !== true, saveLabel: 'Save changes', onSave: value => mutate('edit', value), onCancel: () => { request.cancel(); setEditing(false) } }) : null,
    renaming ? h('form', { className: 'bt-workflow-editor', onSubmit: event => { event.preventDefault(); if (title.trim()) mutate('rename', { title: title.trim() }) } },
      h('label', null, text('Workflow name'), h('input', { className: 'bt-input', 'aria-label': text('Workflow name'), value: title, maxLength: 120, disabled: !canEdit || request.busy, required: true, onChange: event => setTitle(event.target.value) })),
      h('div', { className: 'bt-workflow-actions' }, h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { request.cancel(); setRenaming(false) } }, text('Cancel')), h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: !canEdit || request.busy || !title.trim() }, text('Save name')))) : null,
    !editing && !renaming ? h('div', { className: 'bt-workflow-actions' }, active ? [
      h('button', { key: 'edit', type: 'button', className: 'bt-soft bt-soft-sm', disabled: !canEdit || request.busy, onClick: () => { setEditRevision(item.revision); setEditing(true); setConfirming(false) } }, text('Edit workflow')),
      h('button', { key: 'rename', type: 'button', className: 'bt-soft bt-soft-sm', disabled: !canEdit || request.busy, onClick: () => { setEditRevision(item.revision); setTitle(item.title); setRenaming(true); setConfirming(false) } }, text('Rename')),
      h('button', { key: 'delete', type: 'button', className: 'bt-soft bt-soft-sm bt-danger', disabled: !canEdit || request.busy, onClick: () => confirming ? mutate('delete') : setConfirming(true) }, text(confirming ? 'Confirm delete' : 'Delete workflow')),
      confirming ? h('button', { key: 'keep', type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setConfirming(false) }, text('Cancel')) : null,
    ] : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: !canEdit || request.busy, onClick: () => mutate('restore') }, text('Restore workflow'))) : null,
    active && !editing && !renaming ? h('form', { className: 'bt-workflow-editor', onSubmit: start, 'aria-label': text('Run workflow') },
      Object.entries(item.workflow?.args ?? {}).length ? h('fieldset', { disabled: !allowed || request.busy }, h('legend', null, text('Inputs')), Object.entries(item.workflow.args).map(([name, definition]) => h('label', { key: name }, definition.label || name,
        h('input', { className: 'bt-input', 'aria-label': definition.label || name, value: args[name] ?? '', required: definition.default === undefined, onChange: event => setArgs(previous => ({ ...previous, [name]: event.target.value })) })))) : null,
      inputError ? h('p', { className: 'bt-error', role: 'alert' }, inputError) : null,
      h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: !allowed || request.busy || ['running', 'waiting', 'needs_verification'].includes(run?.status) }, text('Run workflow'))) : null,
    request.error ? h('p', { className: 'bt-error', role: 'alert' }, request.error) : null,
    undo ? h(WorkflowUndo, { key: typeof undo === 'string' ? undo : undo.token, sessionId, undo, readOnly: !canEdit, onUndone: onChanged }) : null,
    run ? h(WorkflowRun, { key: run.id, run, readOnly: !target.allowed || run.sessionId !== sessionId, onChange: updateRun, onWorkflowChanged: onChanged }) : null,
    h('div', { className: 'bt-workflow-history' }, h('h3', null, text('Run history')),
      history.length ? h('ul', null, history.map(entry => h('li', { key: entry.id },
        h('span', null, text(RUN_STATUS[entry.status] ?? entry.status)),
        entry.startedAt ? h('time', null, new Date(entry.startedAt).toLocaleString()) : null,
        entry.sessionId ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: request.busy, onClick: () => { void request.run('run-status', { sessionId: entry.sessionId, runId: entry.id }, updateRun, { write: false }) } }, text('Check run status')) : null))) : h('p', { className: 'bt-set-hint' }, text('No runs yet.'))))
}

function Library({ sessionId, roster }) {
  const text = useLocalText()
  const [items, setItems] = useState(null)
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [query, setQuery] = useState('')
  const [deleted, setDeleted] = useState(false)
  const [selected, setSelected] = useState('')
  const [detail, setDetail] = useState(null)
  const [detailError, setDetailError] = useState('')
  const latest = useRef(null)
  latest.current = `${sessionId ?? ''}:${selected}:${refresh}`
  useEffect(() => subscribe(() => setRefresh(value => value + 1)), [])
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    call('workflow-list', sessionId ? { sessionId } : {}, controller.signal).then(value => {
      if (!controller.signal.aborted) setItems(value.items ?? [])
    }, failure => { if (!controller.signal.aborted && failure?.name !== 'AbortError') setError(hostText(failure.message)) })
    return () => controller.abort()
  }, [sessionId, refresh])
  useEffect(() => {
    if (!selected) return undefined
    const controller = new AbortController()
    const started = latest.current
    setDetail(previous => previous?.id === selected ? previous : null)
    setDetailError('')
    call('workflow-read', { ...(sessionId ? { sessionId } : {}), id: selected }, controller.signal).then(value => {
      if (!controller.signal.aborted && latest.current === started) setDetail(value)
    }, failure => { if (!controller.signal.aborted && latest.current === started && failure?.name !== 'AbortError') setDetailError(hostText(failure.message)) })
    return () => controller.abort()
  }, [sessionId, selected, refresh])
  const changed = value => {
    setItems(previous => (previous ?? []).map(entry => entry.id === value.id ? value : entry))
    setDetail(previous => ({ ...value, history: previous?.history ?? [] }))
  }
  const visible = (items ?? []).filter(item => (item.status === 'deleted') === deleted && (!query.trim() || `${item.title} ${item.workflow?.summary ?? ''}`.toLowerCase().includes(query.toLowerCase().trim())))
  return h('section', { className: 'bt-workflow-library', 'aria-label': text('Workflows') },
    h('div', { className: 'bt-workflow-actions' },
      h('input', { className: 'bt-input', type: 'search', 'aria-label': text('Search workflows'), placeholder: text('Search workflows'), value: query, onChange: event => setQuery(event.target.value) }),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setRefresh(value => value + 1) }, text('Refresh')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', 'aria-pressed': deleted, onClick: () => { setDeleted(value => !value); setSelected(''); setDetail(null) } }, text(deleted ? 'Show active' : 'Show deleted'))),
    error ? h('p', { className: 'bt-error', role: 'alert' }, error) : null,
    items === null && !error ? h('p', { className: 'bt-set-hint', role: 'status' }, text('Loading…')) : null,
    items !== null && !visible.length ? h('p', { className: 'bt-set-hint', role: 'status' }, text(deleted ? 'No deleted workflows.' : 'No workflows saved.')) : null,
    h('div', { className: 'bt-set-card' }, visible.map(item => h('button', { key: item.id, type: 'button', className: 'bt-set-row bt-workflow-row', 'data-workflow-id': item.id, 'aria-expanded': selected === item.id, onClick: () => { setSelected(item.id); setDetailError('') } }, item.title))),
    selected && !detail ? h('p', { className: detailError ? 'bt-error' : 'bt-set-hint', role: detailError ? 'alert' : 'status' }, detailError || text('Loading…')) : null,
    detail?.id === selected ? h(WorkflowDetail, { key: `${sessionId ?? ''}:${detail.id}`, item: detail, sessionId, roster, onChanged: changed }) : null)
}

export function WorkflowLibrary(props) {
  const text = useLocalText()
  if (!workflowsEnabled(props.roster?.prefs)) return h('p', { className: 'bt-set-hint', role: 'status' }, text('Workflows are turned off. Enable them in General settings.'))
  return h(OverlayBoundary, { name: 'workflow-library', reset: props.sessionId ?? 'library' }, h(Library, { key: props.sessionId ?? 'library', ...props }))
}
