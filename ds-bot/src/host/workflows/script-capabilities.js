import { supportedStep, workflowToolService } from './replay.js'

function toolAvailable(rt, context, name) {
  const hidden = rt.hiddenToolsFor?.(context.sessionId)
  if (hidden?.has(name)) return false
  const tools = workflowToolService(rt, context.agent)
  if (tools?.get?.(name, context.agent)) return true
  if (hidden?.has('run_code') || !tools?.get?.('run_code', context.agent)) return false
  const program = rt.codeModeRegistryFor?.(context.agent)?.program
  return program ? program.bindings(context.agent).some(tool => tool.name === name) : undefined
}

export function previewScriptCapabilities(rt, context, calls, jobs) {
  const missing = new Set()
  let jobCapability
  for (const call of calls) {
    const input = call.input ?? {}
    if (call.kind === 'local.job' || call.kind === 'step.shell') {
      const capability = call.kind === 'local.job' ? jobs.capability?.(context, input.shell) : jobs.foregroundCapability?.(context, input.shell)
      if (call.kind === 'local.job') jobCapability = capability
      if (capability?.reason) missing.add(capability.reason)
    } else if (call.kind === 'step.app') {
      if (!input.app || !input.tool) {
        missing.add('App and tool selections will be checked when this workflow runs.')
      } else if (!supportedStep(rt, { ...input, kind: 'app' }, context) || toolAvailable(rt, context, input.tool) === false) {
        missing.add(`The app action ${input.app}/${input.tool} is unavailable in this conversation.`)
      }
    } else if (['step.file', 'step.browser'].includes(call.kind)) {
      const tool = call.kind === 'step.file' ? 'write' : 'browser_open'
      if (toolAvailable(rt, context, tool) === false) missing.add(`The ${tool} tool is unavailable in this conversation.`)
    }
  }
  return { ...(missing.size ? { missingCapabilities: [...missing] } : {}), ...(jobCapability ? { jobCapability } : {}) }
}
