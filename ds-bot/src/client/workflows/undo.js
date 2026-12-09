import { createElement as h, useState } from 'react'
import { useWorkflowRequest } from './request.js'
import { useLocalText } from './copy.js'

export function WorkflowUndo({ sessionId, undo, readOnly, onUndone, onCommitted }) {
  const text = useLocalText()
  const [done, setDone] = useState(false)
  const token = typeof undo === 'string' ? undo : undo?.token
  const request = useWorkflowRequest(`${sessionId}:${token}`, readOnly)
  if (!token) return null
  const expired = Number.isFinite(undo?.expiresAt) && undo.expiresAt <= Date.now()
  return h('div', { className: 'bt-workflow-actions' },
    done ? h('p', { className: 'bt-set-hint', role: 'status' }, text('Change undone')) : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly || request.busy || expired, onClick: () => {
      void request.run('undo', { sessionId, token }, value => { setDone(true); onUndone?.(value) }, { onCommitted })
    } }, text('Undo')),
    request.error ? h('p', { className: 'bt-error', role: 'alert' }, request.error) : null)
}
