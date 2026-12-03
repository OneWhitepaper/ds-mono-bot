import { createElement as h, Fragment, useState } from 'react'
import { OverlayBoundary } from '../overlay-boundary.js'
import { WorkflowEditor } from './editor.js'
import { workflowTarget } from './model.js'
import { useWorkflowRequest } from './request.js'
import { useLocalText } from './copy.js'
import { workflowActions } from './turn-actions.js'
import { clear as clearSaved, dismiss, isDismissed, isSaved, markSaved } from './state.js'
import { CloseIcon } from '../icons.js'
import { useTurnFacts } from '../turn-facts.js'
import { workflowsEnabled } from '../../shared/workflows/feature.js'
import { WorkflowUndo } from './undo.js'
import { WorkflowActivity } from './activity.js'

const useNoTools = () => undefined

function TurnWorkflow({ sessionId, turn, roster }) {
  const text = useLocalText()
  const scope = `${sessionId}:${turn.turn}`
  const target = workflowTarget(roster, sessionId)
  const request = useWorkflowRequest(scope, !target.allowed)
  const [preview, setPreview] = useState(null)
  const [empty, setEmpty] = useState(false)
  const [saved, setSaved] = useState(() => isSaved(scope))
  const [hidden, setHidden] = useState(() => !saved && isDismissed(scope))
  const [open, setOpen] = useState(false)
  const [undo, setUndo] = useState(null)
  const [undone, setUndone] = useState(false)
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
    void request.run('save', { sessionId, draftId: preview.draftId, ...value }, result => { markSaved(scope); setSaved(true); setUndone(false); setUndo(result.undo); setOpen(false); setPreview(null) })
  }
  const decisionHint = preview?.decisionStatus === 'detected' ? 'Review the suggested conditions before saving.'
    : preview?.decisionStatus === 'unavailable' ? 'No conditions were suggested. Verify any conditional steps before saving.' : ''
  if (hidden) return null
  return h('section', { className: 'bt-workflow-turn', 'aria-label': text('Workflows') },
    undone ? h('p', { className: 'bt-set-hint', role: 'status' }, text('Change undone')) : null,
    saved ? h('div', null, h('p', { className: 'bt-set-hint', role: 'status' }, text('Workflow saved')), h(WorkflowUndo, { sessionId, undo, readOnly: !target.allowed, onUndone: () => { clearSaved(scope); setSaved(false); setUndo(null); setUndone(true) } })) : !open ? h('div', { className: 'bt-workflow-actions' },
      h('button', { type: 'button', className: 'bt-tool bt-workflow-trigger', disabled: !target.allowed, title: target.reason ? text(target.reason) : undefined, onClick: inspect }, text('Save workflow')),
      h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': text('Close'), title: text('Close'), onClick: () => { dismiss(scope); setHidden(true) } }, h(CloseIcon))) : null,
    open ? h('div', { className: 'bt-set-card bt-workflow-card', 'aria-busy': request.busy },
      h('h3', null, text('Preview workflow')),
      preview?.draft?.outcome ? h('p', { className: 'bt-set-hint' }, preview.draft.outcome) : null,
      decisionHint ? h('p', { className: 'bt-set-hint', role: 'status' }, text(decisionHint)) : null,
      preview ? h(WorkflowEditor, { initial: preview.workflow, views: preview.steps ?? preview.draft?.steps, disabled: !target.allowed, busy: request.busy, onSave: save, onCancel: close, allowSharing: roster.byId?.[sessionId]?.private !== true }) : h('div', null,
        h('p', { className: 'bt-set-hint', role: 'status' }, text(empty ? 'No replayable actions in this turn.' : request.busy ? 'Loading…' : 'Request failed')),
        !request.busy && !empty ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: !target.allowed, onClick: inspect }, text('Retry')) : null,
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: close }, text('Cancel'))),
      request.error ? h('p', { className: 'bt-error', role: 'alert' }, request.error) : null) : null)
}

export function WorkflowTurnTail({ sessionId, turn, useRoster, useTurnTools = useNoTools, actions }) {
  const roster = useRoster(value => value)
  const enabled = workflowsEnabled(roster.prefs)
  const tools = useTurnTools(String(turn?.turn))
  const hasFacts = typeof actions?.turnFacts === 'function' && typeof actions?.watchTurns === 'function'
  const facts = useTurnFacts(sessionId, actions, hasFacts && enabled)
  if (!enabled || !sessionId || turn?.status !== 'closed' || !Number.isInteger(turn.turn)) return null
  const laterClosed = facts.turns?.values && [...facts.turns.values()].some(value => value.turn > turn.turn && value.status === 'closed')
  const activity = hasFacts && !laterClosed ? h(OverlayBoundary, { name: 'workflow-activity', reset: sessionId, actions },
    h(WorkflowActivity, { sessionId, turn: turn.turn, roster, busy: facts.openTurn !== undefined })) : null
  if (facts.openTurn !== undefined) return null
  if (facts.turns?.values && [...facts.turns.values()].some(value => value.turn > turn.turn)) return activity
  if (roster.ready && !workflowTarget({ ...roster, readOnly: false }, sessionId).allowed) return null
  const reason = turn.end?.data?.reason?.kind
  if (!turn.start || reason !== 'completed') return activity
  // Missing history and internal discovery calls are not evidence of a reusable task.
  if (!workflowActions(tools?.map(value => value.root) ?? turn.workflowTools)) return activity
  return h(Fragment, null, activity, h(OverlayBoundary, { name: 'workflow-preview', reset: `${sessionId}:${turn.turn}`, actions },
    h(TurnWorkflow, { key: `${sessionId}:${turn.turn}`, sessionId, turn, roster, actions })))
}
