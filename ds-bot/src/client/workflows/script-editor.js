import { createElement as h, useEffect, useRef, useState } from 'react'
import { ActionCard, SettledCard } from '../ui/card.js'
import { useLocalText } from './copy.js'
import { useWorkflowRequest } from './request.js'
import { hostText } from '../i18n.js'

export function ScriptDefinition({ workflow }) {
  const text = useLocalText()
  return h('div', { className: 'bt-workflow-editor' },
    h('div', null, h('strong', null, text('Input definitions (JSON)')),
      h('pre', { className: 'bt-workflow-output', tabIndex: 0 }, JSON.stringify(workflow.args, null, 2))),
    h('div', null, h('strong', null, text('Script source')),
      h('pre', { className: 'bt-workflow-output', tabIndex: 0 }, workflow.source)))
}

export function ScriptConfirmation({ sessionId, draft, disabled, onEdit, onCancel, onSaved }) {
  const text = useLocalText()
  const request = useWorkflowRequest(`${sessionId}:${draft.draftId}:${draft.digest}`, disabled)
  const card = useRef(null)
  useEffect(() => { if (onEdit || onCancel) card.current?.focus() }, [draft.draftId])
  const [saved, setSaved] = useState(false)
  const confirm = () => {
    if (disabled || saved || draft.workflow?.kind !== 'script' || !draft.digest || !draft.draftId) return
    void request.run('script-save', { sessionId, draftId: draft.draftId, title: draft.title, digest: draft.digest }, item => { setSaved(true); onSaved?.(item) })
  }
  if (saved) return h(SettledCard, { title: draft.title, checked: true, checkedLabel: text('Workflow saved') })
  return h(ActionCard, {
    title: draft.title, cardRef: card, tabIndex: -1,
    detail: draft.workflow.summary,
    busy: request.busy,
    error: request.error,
    dataAttrs: { 'data-workflow-draft': draft.draftId },
    buttons: [
      onCancel && { label: text('Cancel'), disabled: request.busy, onClick: onCancel },
      onEdit && { label: text('Edit draft'), disabled: request.busy, onClick: onEdit },
      { label: text('Confirm and save'), variant: 'primary', disabled: disabled || request.busy || !draft.digest, onClick: confirm },
    ],
  }, h(ScriptDefinition, { workflow: draft.workflow }),
  draft.jobCapability?.reason ? h('p', { className: 'bt-set-hint', role: 'status' }, hostText(draft.jobCapability.reason)) : null,
  draft.missingCapabilities?.length ? h('p', { className: 'bt-set-hint', role: 'status' }, text('Unavailable tools'), ' · ', draft.missingCapabilities.join(', ')) : null)
}

export function ScriptEditor({ sessionId, item, revision, runId, disabled, onSaved, onCancel }) {
  const text = useLocalText()
  const request = useWorkflowRequest(`${sessionId}:${item?.id ?? 'new'}:${revision ?? ''}`, disabled)
  const [title, setTitle] = useState(item?.title ?? '')
  const [summary, setSummary] = useState(item?.workflow.summary ?? '')
  const [source, setSource] = useState(item?.workflow.source ?? '')
  const [argsText, setArgsText] = useState(() => JSON.stringify(item?.workflow.args ?? {}, null, 2))
  const [error, setError] = useState('')
  const [draft, setDraft] = useState(null)
  const preview = event => {
    event.preventDefault()
    if (disabled || request.busy) return
    let args
    try { args = JSON.parse(argsText || '{}') } catch { args = null }
    if (!args || typeof args !== 'object' || Array.isArray(args)) { setError(text('Enter a JSON object for the inputs.')); return }
    setError('')
    void request.run(item ? 'script-edit-preview' : 'script-preview', {
      sessionId, title: title.trim(), summary: summary.trim(), source, args,
      ...(item ? { id: item.id, revision, ...(runId ? { runId } : {}) } : {}),
    }, value => {
      if (value?.workflow?.kind !== 'script' || !value.draftId || !value.digest) { setError(text('Request failed')); return }
      setDraft(value)
    })
  }
  if (draft) return h(ScriptConfirmation, { key: draft.draftId, sessionId, draft, disabled, onSaved, onCancel, onEdit: () => setDraft(null) })
  const locked = disabled || request.busy
  return h(ActionCard, {
    as: 'form', title: text(item ? 'Edit workflow' : 'Create script workflow'), className: 'bt-workflow-editor', onSubmit: preview, busy: request.busy, error: error || request.error,
    buttons: [
      { label: text('Cancel'), onClick: () => { request.cancel(); onCancel() } },
      { label: text('Preview workflow'), type: 'submit', variant: 'primary', disabled: locked || !title.trim() || !summary.trim() || !source.trim() },
    ],
  },
  h('label', null, text('Workflow name'), h('input', { className: 'bt-input', autoFocus: true, value: title, required: true, disabled: locked, maxLength: 120, onChange: event => setTitle(event.target.value) })),
  h('label', null, text('Summary'), h('input', { className: 'bt-input', value: summary, required: true, disabled: locked, maxLength: 160, onChange: event => setSummary(event.target.value) })),
  h('label', null, text('Script source'), h('textarea', { className: 'bt-input bt-workflow-json', 'aria-label': text('Script source'), value: source, required: true, disabled: locked, spellCheck: false, onChange: event => setSource(event.target.value) })),
  h('label', null, text('Input definitions (JSON)'), h('textarea', { className: 'bt-input bt-input-area', 'aria-label': text('Input definitions (JSON)'), value: argsText, disabled: locked, spellCheck: false, onChange: event => setArgsText(event.target.value) })))
}

export function ScriptRepair({ run, readOnly, onChanged }) {
  const text = useLocalText()
  const request = useWorkflowRequest(`${run.sessionId}:${run.id}`, readOnly)
  const [item, setItem] = useState(null)
  const [message, setMessage] = useState('')
  const inspect = () => {
    setMessage('')
    void request.run('read', { sessionId: run.sessionId, id: run.workflowId }, value => {
      if (value.workflow?.kind !== 'script' || value.revision !== run.revision) setMessage(text('A newer revision is already saved. Open it in Workflows.'))
      else if (value.status !== 'active' || value.editable === false) setMessage(text('Workflows are read-only in this view.'))
      else setItem(value)
    }, { write: false })
  }
  if (item) return h(ScriptEditor, { sessionId: run.sessionId, item, revision: run.revision, runId: run.id, disabled: readOnly,
    onCancel: () => setItem(null), onSaved: value => { setItem(null); setMessage(text('Workflow updated')); onChanged?.(value) } })
  return h('div', null,
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly || request.busy, onClick: inspect }, text('Edit failed script')),
    message ? h('p', { className: 'bt-set-hint', role: 'status' }, message) : null,
    request.error ? h('p', { className: 'bt-error', role: 'alert' }, request.error) : null)
}
