import { createElement as h } from 'react'
import { OverlayBoundary } from '../overlay-boundary.js'
import { workflowsEnabled } from '../../shared/workflows/feature.js'
import { WorkflowActivity } from './activity.js'
import { workflowToolEvidence } from './activity-model.js'

const useNoTools = () => undefined

export function WorkflowTurnTail({ sessionId, turn, useRoster, useTurnTools = useNoTools, actions }) {
  const roster = useRoster(value => value)
  const tools = useTurnTools(String(turn?.turn))
  const hasFacts = typeof actions?.turnFacts === 'function' && typeof actions?.watchTurns === 'function'
  if (!hasFacts || !workflowsEnabled(roster.prefs) || !sessionId || turn?.status !== 'closed' || !Number.isInteger(turn.turn)) return null
  const evidence = workflowToolEvidence(tools?.map(value => value.root) ?? turn.workflowTools, turn.turn)
  return h(OverlayBoundary, { name: 'workflow-activity', reset: sessionId, actions },
    h(WorkflowActivity, { sessionId, turn: turn.turn, roster, actions, evidence }))
}
