import { bareToolName } from '../../shared/meta-tools.js'

export const pendingWorkflow = run => Boolean(run.cleanupPending) || ['running', 'waiting', 'needs_verification'].includes(run.status)
export const workflowTurn = value => Number.isSafeInteger(value) && value > 0 ? value : undefined
export const workflowAnchor = run => Object.hasOwn(run, 'anchorTurn') ? workflowTurn(run.anchorTurn) : workflowTurn(run.turn)
export const isWorkflowMutationTool = name => ['run_workflow', 'workflow_edit', 'propose_workflow'].includes(bareToolName(name || ''))

export function workflowActivityRows(snapshot, { turn, dock = false, openTurn }) {
  return {
    drafts: dock ? snapshot.drafts ?? [] : [],
    runs: (snapshot.runs ?? []).filter(run => dock ? pendingWorkflow(run) : !pendingWorkflow(run) && workflowAnchor(run) === workflowTurn(turn) && workflowTurn(turn) !== undefined),
    changes: (snapshot.changes ?? []).filter(change => dock ? workflowTurn(change.turn) === undefined || (workflowTurn(openTurn) !== undefined && change.turn === openTurn) : workflowTurn(change.turn) === workflowTurn(turn) && workflowTurn(turn) !== undefined),
  }
}

export function workflowToolEvidence(roots, turn) {
  if (workflowTurn(turn) === undefined || !Array.isArray(roots)) return undefined
  const parts = []
  const seen = new Set()
  const visit = (tool, path) => {
    if (!tool || seen.has(tool)) return
    seen.add(tool)
    if (isWorkflowMutationTool(tool.name || tool.call?.name)) parts.push(`${tool.callId ?? tool.id ?? path}:${tool.kind ?? ''}:${tool.phase ?? ''}:${tool.isError === true}`)
    for (const [index, child] of (tool.subCalls ?? []).entries()) visit(child, `${path}.${index}`)
  }
  roots.forEach((tool, index) => visit(tool, String(index)))
  return parts.length ? { turn, key: parts.join('|') } : undefined
}
