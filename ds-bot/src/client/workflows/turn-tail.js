import { createElement as h, useState } from 'react'
import { OverlayBoundary } from '../overlay-boundary.js'
import { WorkflowEditor } from './editor.js'
import { workflowTarget } from './model.js'
import { useWorkflowRequest } from './request.js'
import { useLocalText } from './copy.js'

function TurnWorkflow({ sessionId, turn, roster }) {
  const text = useLocalText()
  const scope = `${sessionId}:${turn.turn}`
  const target = workflowTarget(roster, sessionId)
  const request = useWorkflowRequest(scope, !target.allowed)
  const [preview, setPreview] = useState(null)
  const [empty, setEmpty] = useState(false)
  const [saved, setSaved] = useState(false)
  const [open, setOpen] = useState(false)
  const close = () => { request.cancel(); setOpen(false); setPreview(null); setEmpty(false) }
  const inspect = () => {
    if (!target.allowed) return
    setOpen(true)
    setEmpty(false)
    void request.run('preview', { sessionId, turn: turn.turn }, value => {
      if (!value) setEmpty(true)
      else setPreview(value)
    })
  }
  const save = value => {
    if (!target.allowed || !preview || preview.source?.sessionId !== sessionId || preview.source.turn !== turn.turn) return
    void request.run('save', { sessionId, draftId: preview.draftId, ...value }, () => { setSaved(true); setOpen(false); setPreview(null) })
  }
  const decisionHint = preview?.decisionStatus === 'detected' ? 'Review the suggested conditions before saving.'
    : preview?.decisionStatus === 'unavailable' ? 'No conditions were suggested. Verify any conditional steps before saving.' : ''
  return h('section', { className: 'bt-workflow-turn', 'aria-label': text('Workflows') },
    saved ? h('p', { className: 'bt-set-hint', role: 'status' }, text('Workflow saved')) : !open ? h('button', { type: 'button', className: 'bt-tool bt-workflow-trigger', disabled: !target.allowed, title: target.reason ? text(target.reason) : undefined, onClick: inspect }, text('Save workflow')) : null,
    open ? h('div', { className: 'bt-set-card bt-workflow-card', 'aria-busy': request.busy },
      h('h3', null, text('Preview workflow')),
      decisionHint ? h('p', { className: 'bt-set-hint', role: 'status' }, text(decisionHint)) : null,
      preview ? h(WorkflowEditor, { initial: preview.workflow, views: preview.steps ?? preview.draft?.steps, disabled: !target.allowed, busy: request.busy, onSave: save, onCancel: close, allowSharing: roster.byId?.[sessionId]?.private !== true }) : h('div', null,
        h('p', { className: 'bt-set-hint', role: 'status' }, text(empty ? 'No replayable actions in this turn.' : request.busy ? 'Loading…' : 'Request failed')),
        !request.busy && !empty ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: !target.allowed, onClick: inspect }, text('Retry')) : null,
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: close }, text('Cancel'))),
      request.error ? h('p', { className: 'bt-error', role: 'alert' }, request.error) : null) : null)
}

export function WorkflowTurnTail({ sessionId, turn, useRoster, actions }) {
  const roster = useRoster(value => value)
  if (!sessionId || turn?.status !== 'closed' || !Number.isInteger(turn.turn)) return null
  if (roster.ready && !workflowTarget({ ...roster, readOnly: false }, sessionId).allowed) return null
  const reason = turn.end?.data?.reason?.kind
  if (reason && reason !== 'completed') return null
  const process = turn.data?.get?.('turn-process')
  // A missing projection can mean a partial history window, not a text-only turn.
  if (turn.start && reason === 'completed' && process && process.toolCallCount === 0 && (process.subagentCount ?? 0) === 0) return null
  return h(OverlayBoundary, { name: 'workflow-preview', reset: `${sessionId}:${turn.turn}`, actions },
    h(TurnWorkflow, { key: `${sessionId}:${turn.turn}`, sessionId, turn, roster, actions }))
}
