import { createElement as h } from 'react'
import { WorkflowRun } from './run.js'
import { WorkflowUndo } from './undo.js'
import { workflowTarget, RUN_STATUS } from './model.js'
import { useLocalText } from './copy.js'
import { useTurnFacts } from '../turn-facts.js'
import { workflowsEnabled } from '../../shared/workflows/feature.js'
import { workflowActivityRows, workflowToolEvidence } from './activity-model.js'
import { useWorkflowActivityState, useWorkflowActivityScope } from './activity-state.js'

const useNoTools = () => undefined

export function WorkflowActivityDock({ sessionId, useRoster, actions, useTurnTools = useNoTools }) {
  const roster = useRoster(value => value)
  const active = workflowsEnabled(roster.prefs) && typeof actions?.turnFacts === 'function' && typeof actions?.watchTurns === 'function'
  const facts = useTurnFacts(sessionId, actions, active)
  const turn = facts.openTurn ?? (facts.turns?.values ? Math.max(-1, ...[...facts.turns.values()].map(row => row.turn)) : -1)
  const tools = useTurnTools(String(turn))
  const evidence = workflowToolEvidence(tools?.map(value => value.root), turn) ?? facts.workflowActivity
  if (!active) return null
  return h(WorkflowActivity, { sessionId, roster, actions, dock: true, openTurn: facts.openTurn, evidence })
}

export function WorkflowActivity({ sessionId, turn, roster, actions, dock = false, openTurn, evidence }) {
  const text = useLocalText()
  const target = workflowTarget(roster, sessionId)
  const allowed = workflowTarget({ ...roster, readOnly: false }, sessionId).allowed
  const scope = useWorkflowActivityScope(roster, sessionId, actions, allowed)
  const state = useWorkflowActivityState(sessionId, allowed, scope, evidence)
  const { runs, changes } = workflowActivityRows(state, { turn, dock, openTurn })
  const error = dock ? state.error : ''
  if (!allowed || (!runs.length && !changes.length && !error)) return null
  return h('section', { className: 'bt-workflow-activity', 'aria-label': text('Workflow activity'), 'data-workflow-placement': dock ? 'dock' : 'turn', ...(dock ? {} : { 'data-workflow-turn': turn }) },
    changes.map(change => h('details', { key: `edit:${change.id}:${change.revision ?? change.at}`, className: 'bt-set-card bt-workflow-chat-card', 'data-workflow-chat-card': 'edit' },
      h('summary', null, text('Workflow updated'), ' · ', change.title),
      h(WorkflowUndo, { sessionId, undo: change.undo, readOnly: !target.allowed }))),
    runs.map(run => h('details', { key: run.id, className: 'bt-set-card bt-workflow-chat-card', 'data-workflow-chat-card': 'run', 'data-workflow-run-id': run.id },
      h('summary', null, run.title, ' · ', text(RUN_STATUS[run.status] ?? run.status)),
      h(WorkflowRun, { run, turn, managed: true, readOnly: !target.allowed, onChange: state.update }))),
    error ? h('div', null, h('p', { className: 'bt-error', role: 'alert' }, error), h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: state.refresh }, text('Retry'))) : null)
}
