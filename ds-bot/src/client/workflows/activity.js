import { createElement as h, Fragment, useState } from 'react'
import { ActionCard, CardDock, SettledCard } from '../ui/card.js'
import { ScriptConfirmation } from './script-editor.js'
import { OverlayBoundary } from '../overlay-boundary.js'
import { WorkflowCaptureDock } from './capture-dock.js'
import { isWorkflowCaptureTurn } from './turn-actions.js'
import { WorkflowRun } from './run.js'
import { WorkflowUndo } from './undo.js'
import { workflowTarget, RUN_STATUS } from './model.js'
import { useLocalText } from './copy.js'
import { useTurnFacts } from '../turn-facts.js'
import { workflowsEnabled } from '../../shared/workflows/feature.js'
import { pendingWorkflow, workflowActivityRows, workflowToolEvidence } from './activity-model.js'
import { useWorkflowActivityState, useWorkflowActivityScope } from './activity-state.js'

const useNoTools = () => undefined

export function WorkflowActivityDock({ sessionId, useRoster, actions, useTurnTools = useNoTools }) {
  const roster = useRoster(value => value)
  const active = workflowsEnabled(roster.prefs) && typeof actions?.turnFacts === 'function' && typeof actions?.watchTurns === 'function'
  const facts = useTurnFacts(sessionId, actions, active)
  const latest = latestTurn(facts.turns)
  const turn = facts.openTurn ?? latest?.turn
  const tools = useTurnTools(String(turn))
  const roots = tools?.map(value => value.root)
  const evidence = workflowToolEvidence(roots, turn) ?? facts.workflowActivity
  const eligible = active && workflowTarget({ ...roster, readOnly: false }, sessionId).allowed
  const scope = useWorkflowActivityScope(roster, sessionId, actions, eligible)
  if (!active) return null
  const capture = eligible && latest && facts.openTurn === undefined
    && (isWorkflowCaptureTurn(latest, roots) || facts.workflowCaptureTurn === latest.turn)
  const captureKey = JSON.stringify([scope, turn])
  return h(Fragment, null,
    h(WorkflowActivity, { sessionId, roster, actions, dock: true, openTurn: facts.openTurn, evidence }),
    capture ? h(OverlayBoundary, { name: 'workflow-preview', reset: captureKey, actions },
      h(WorkflowCaptureDock, { key: captureKey, sessionId, turn, roster, scope })) : null)
}

function latestTurn(turns) {
  let latest
  for (const row of turns?.values() ?? []) {
    if (!latest || row.turn > latest.turn) latest = row
  }
  return latest
}

export function WorkflowActivity({ sessionId, turn, roster, actions, dock = false, openTurn, evidence }) {
  const text = useLocalText()
  const target = workflowTarget(roster, sessionId)
  const allowed = workflowTarget({ ...roster, readOnly: false }, sessionId).allowed
  const scope = useWorkflowActivityScope(roster, sessionId, actions, allowed)
  const state = useWorkflowActivityState(sessionId, allowed, scope, evidence)
  const { runs, changes, drafts } = workflowActivityRows(state, { turn, dock, openTurn })
  const error = dock ? state.error : ''
  if (!allowed || (!runs.length && !changes.length && !drafts.length && !error)) return null
  const cards = h('section', { className: 'bt-workflow-activity', 'aria-label': text('Workflow activity'), 'data-workflow-placement': dock ? 'dock' : 'turn', ...(dock ? {} : { 'data-workflow-turn': turn }) },
    drafts.map(draft => h(ScriptConfirmation, { key: draft.draftId, sessionId, draft, disabled: !target.allowed })),
    changes.map(change => h(FinishedActivity, { key: `edit:${change.id}:${change.revision ?? change.at}`, title: `${text('Workflow updated')} · ${change.title}`, dataAttrs: { 'data-workflow-chat-card': 'edit' } },
      h(WorkflowUndo, { sessionId, undo: change.undo, readOnly: !target.allowed }))),
    runs.map(run => {
      const title = `${run.title} · ${text(RUN_STATUS[run.status] ?? run.status)}`
      const attrs = { 'data-workflow-chat-card': 'run', 'data-workflow-run-id': run.id }
      const body = h(WorkflowRun, { run, turn, managed: true, readOnly: !target.allowed, onChange: state.update })
      return pendingWorkflow(run) ? h(ActionCard, { key: run.id, as: 'details', header: h('summary', null, title), ariaLabel: title, dataAttrs: attrs, className: 'bt-workflow-chat-card', wrap: false }, body)
        : h(FinishedActivity, { key: run.id, title, dataAttrs: attrs }, body)
    }),
    error ? h('div', null, h('p', { className: 'bt-error', role: 'alert' }, error), h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: state.refresh }, text('Retry'))) : null)
  return dock ? h(CardDock, null, cards) : cards
}

function FinishedActivity({ title, dataAttrs, children }) {
  const [open, setOpen] = useState(false)
  return h(SettledCard, { title, dataAttrs, inline: false, expandable: true, open, showBody: open, onToggle: () => setOpen(value => !value) }, children)
}
