import { bareToolName, metaToolName } from '../../shared/meta-tools.js'
import { blocksWorkflowCapture, isWorkflowControlTool } from '../../shared/workflows/capture-tools.js'
import { burgerLayers, burgerWorthy } from '../../shared/workflows/layers.js'

const NAMES = { write: 'Write', edit: 'Edit', read: 'Read', bash: 'Bash', glob: 'Glob', grep: 'Grep', web_search: 'WebSearch', web_fetch: 'WebFetch' }
const INTERNAL = new Set(['list_bots', 'list_bot_models', 'list_capabilities', 'list_agents', 'list_subagent_models', 'ask_user', 'show_view'])

export function workflowActions(roots) {
  if (!Array.isArray(roots)) return false
  const messages = []
  const seen = new Set()
  const visit = tool => {
    if (!tool || seen.has(tool)) return true
    seen.add(tool)
    if (tool.kind !== 'tool-result' || tool.isError || tool.error) return false
    const name = tool.name || tool.call?.name || ''
    const bare = bareToolName(name)
    if (blocksWorkflowCapture(name) || ['run_workflow', 'workflow_edit', 'propose_workflow'].includes(bare)) return false
    if (bare !== 'run_code' && !INTERNAL.has(bare) && !metaToolName(bare) && !isWorkflowControlTool(name)) {
      const id = `tool-${messages.length}`
      let input = tool.argsRaw ?? tool.call?.argsRaw ?? '{}'
      let activityName = NAMES[name] ?? name
      if (bare === 'delegate_work') {
        let args
        try { args = JSON.parse(input) } catch { return false }
        if (typeof args?.to !== 'string' || typeof args?.goal !== 'string') return false
        activityName = 'coordinate_bots'
        input = JSON.stringify({ bot_ids: [args.to], message: args.goal })
      }
      messages.push({ id, role: 'bot', kind: 'activity', tool: { name: activityName, itemId: id, input, ok: true } })
    }
    return (tool.subCalls ?? []).every(visit)
  }
  // The preview endpoint also requires a complete successful turn; never offer
  // a draft from missing history or an unfinished PTC child.
  return roots.every(visit) && burgerWorthy(burgerLayers(messages))
}

export function isWorkflowCaptureTurn(turn, roots = turn?.workflowTools) {
  return turn?.status === 'closed' && turn.start && turn.end?.data?.reason?.kind === 'completed'
    && Number.isSafeInteger(turn.turn) && turn.turn > 0 && workflowActions(roots)
}
