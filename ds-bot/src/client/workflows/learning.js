import { createElement as h, useEffect, useState } from 'react'
import { WorkflowEditor } from './editor.js'
import { WorkflowUndo } from './undo.js'
import { useWorkflowRequest } from './request.js'
import { useLocalText } from './copy.js'

export function WorkflowLearning({ run, readOnly, onChanged }) {
  const text = useLocalText()
  const scope = `${run.sessionId}:${run.id}`
  const request = useWorkflowRequest(scope, readOnly)
  const [preview, setPreview] = useState(null)
  const [undo, setUndo] = useState(null)
  const [saved, setSaved] = useState(false)
  useEffect(() => { setPreview(null); setUndo(null); setSaved(false) }, [scope])
  const target = { sessionId: run.sessionId, id: run.workflowId, revision: run.revision, runId: run.id }
  const available = run.learning && !['running', 'cancelled'].includes(run.status) && run.workflowId && Number.isInteger(run.revision)
  if (!available) return null
  const inspect = kind => {
    const offer = run.learning[kind]
    if (!offer) return
    // The latest chat turn may only resume the run; the host selects the actual correction interval.
    void request.run(kind === 'fix' ? 'fix-preview' : 'path-preview', { ...target, ...offer }, value => setPreview({ ...value, kind }))
  }
  const save = ({ choices }) => {
    if (!preview) return
    void request.run(preview.kind === 'fix' ? 'keep-fix' : 'add-path', { ...target, draftId: preview.draftId, choices }, value => {
      setPreview(null)
      setSaved(true)
      setUndo(value.undo)
      onChanged?.(value)
    })
  }
  return h('div', { className: 'bt-workflow-learning', 'aria-label': text('Update workflow') },
    saved ? h('p', { className: 'bt-set-hint', role: 'status' }, text('Workflow updated')) : preview ? h('div', { className: 'bt-set-card bt-workflow-card' },
      h('h3', null, text(preview.kind === 'fix' ? 'Preview fix' : 'Preview new path')),
      h('p', { className: 'bt-set-hint' }, text('Review the recorded actions before updating this workflow.')),
      h(WorkflowEditor, { key: preview.draftId, initial: preview.workflow, views: preview.draft?.steps, disabled: readOnly, busy: request.busy, fragment: true, lockedInputs: preview.lockedInputs ?? [],
        saveLabel: preview.kind === 'fix' ? 'Keep fix' : 'Save new path', onSave: save, onCancel: () => { request.cancel(); setPreview(null) } })) : h('div', { className: 'bt-workflow-actions' },
      run.learning.fix ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly || request.busy, onClick: () => inspect('fix') }, text('Preview fix')) : null,
      run.learning.path ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly || request.busy, onClick: () => inspect('path') }, text('Preview new path')) : null),
    undo ? h(WorkflowUndo, { key: typeof undo === 'string' ? undo : undo.token, sessionId: run.sessionId, undo, readOnly, onUndone: onChanged }) : null,
    request.error ? h('p', { className: 'bt-error', role: 'alert' }, request.error) : null)
}
