// Adapted from OpenMausBot server/skill-burger/edit.ts at f146eefbcc51e51c776625180c288b33c8b84a3f.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
import { workflowStepSchema } from '../../../shared/workflows/format.js'

function rewriteRefs(node, renamed) {
  if (Array.isArray(node)) return node.map(item => rewriteRefs(item, renamed))
  if (!node || typeof node !== 'object') return node
  if (typeof node.$step === 'string' && renamed.has(node.$step)) return { ...node, $step: renamed.get(node.$step) }
  return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, rewriteRefs(value, renamed)]))
}

// Keep the failed step: these actions prepare its next execution, and its consumers still refer to the same id.
export function insertFix(workflow, id, fix) {
  const at = workflow.steps.findIndex(step => step.id === id)
  if (at < 0) return { error: `There is no step ${id}.` }
  if (!fix.length) return { error: 'There is no fix to keep.' }
  if (workflow.steps.length + fix.length > 40) return { error: 'The workflow would have more than 40 steps.' }
  const renamed = new Map()
  const taken = new Set(workflow.steps.map(step => step.id))
  for (const step of fix) {
    let n = 1
    while (taken.has(`${id}_fix${n}`)) n += 1
    renamed.set(step.id, `${id}_fix${n}`)
    taken.add(`${id}_fix${n}`)
  }
  const failed = workflow.steps[at]
  const added = []
  for (const step of fix) {
    if (failed.when && step.when && (!renamed.has(step.when.$step) || step.when.op === 'ne'
      || (step.when.op === 'eq' && (step.when.value === undefined || step.when.value === null || step.when.value === '')))) return { error: 'This fix condition cannot be combined safely with the failed step condition.' }
    const checked = workflowStepSchema.safeParse({ ...rewriteRefs(step, renamed), id: renamed.get(step.id), ...(!step.when && failed.when ? { when: failed.when } : {}) })
    if (!checked.success) return { error: `A fix step cannot be saved: ${checked.error.issues[0]?.message ?? 'invalid'}` }
    added.push(checked.data)
  }
  return { ...workflow, steps: [...workflow.steps.slice(0, at), ...added, ...workflow.steps.slice(at)] }
}
