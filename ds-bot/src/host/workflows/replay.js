import { createHash, randomUUID } from 'node:crypto'
import { replayWorkflowComputer, workflowComputerReason } from './computer-replay.js'
import { computerName } from './computer-target.js'
import { isRecord, portableWorkflowShell, relativeWorkflowPath, safeWorkflowText, workflowData } from './data.js'

export const HARNESS_APP = 'momo-harness'
export const TOOL_OUTPUT_BYTES = 12 * 1024
export const HARNESS_ACTIONS = new Set(['read', 'glob', 'grep', 'edit', 'web_search', 'web_fetch'])
const PROGRAM_ACTIONS = new Set([...HARNESS_ACTIONS, 'bash', 'write', 'browser_open', 'delegate_work'])
const ELEVATION = /^(?:sandbox_permissions|justification|run_in_background|ask_for_escalation|dangerouslyDisableSandbox|approve|approval|credentials)$/i
const WORK_REF = /(?:Delegated|Queued) work #(W[A-Z0-9]+)\b/i
const outputPrefix = 'MOMO_WORKFLOW_RESULT '
const denied = error => ({ ok: false, error })

function toolService(rt, agent) {
  return agent?.ctx?.get?.('tools') ?? rt.ctx?.get?.('tools') ?? rt.ctx?.tools
}

export function connectorId(rt, name, context) {
  const entries = rt.connectorsView?.().connectors ?? []
  const connector = entries.find(item => typeof item.id === 'string' && name.startsWith(`mcp__${item.id}__`))
  if (!connector || !/^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/.test(name)) return undefined
  if (context?.botId && (rt.connectorOffFor?.(context.botId) ?? []).some(prefix => name.startsWith(prefix))) return undefined
  return connector.id
}

export function supportedStep(rt, step, context) {
  if (step.kind === 'computer') return !workflowComputerReason(rt, step)
  if (step.kind === 'decide' || step.kind === 'ai' || step.where === 'yourComputer') return true
  if (step.where === 'vm') return false
  if (step.kind === 'delegate') return context?.kind === 'bot' || (context?.kind === 'agent' && Boolean(rt.agentTeam))
  if (step.kind === 'shell') return portableWorkflowShell(step.run)
  if (step.kind === 'file' || step.kind === 'browser') return true
  return step.kind === 'app' && ((step.app === HARNESS_APP && HARNESS_ACTIONS.has(step.tool)) || (!step.account && connectorId(rt, step.tool, context) === step.app))
}

function filteredArgs(rt, input) {
  if (!isRecord(input)) throw new Error('The tool arguments are invalid.')
  if (Object.keys(input).some(key => ELEVATION.test(key))) throw new Error('A workflow cannot reuse approval, escalation or background options.')
  return workflowData(rt, input, { maxBytes: 192 * 1024 })
}

function ptcCall(rt, context, tools, name, args) {
  const agent = context.agent
  const runtime = agent?.ctx?.get?.('ptcRuntime') ?? rt.ctx?.get?.('ptcRuntime')
  if (!tools.get?.('run_code', agent) || runtime?.language !== 'typescript') return undefined
  const owned = rt.codeModeRegistryFor?.(agent)
  if (owned && !owned.program.bindings(agent).some(tool => tool.name === name)) return undefined
  if (!PROGRAM_ACTIONS.has(name) && !computerName(name) && connectorId(rt, name, context) === undefined) return undefined
  // This program is fixed; the tool name and inputs are JSON literals, never executable input.
  return {
    name: 'run_code',
    args: { description: 'Run a saved MoMo workflow step', code: `{
const value = await tools[${JSON.stringify(name)}](${JSON.stringify(args)});
console.log(${JSON.stringify(outputPrefix)} + JSON.stringify(value));
}` },
  }
}

function fromProgram(result) {
  const logs = result.value?.logs
  const log = Array.isArray(logs) ? logs.filter(line => typeof line === 'string' && line.startsWith(outputPrefix)) : []
  if (result.value?.outputTruncated || log.length !== 1) throw new Error('The tool result was not returned in full.')
  return JSON.parse(log[0].slice(outputPrefix.length))
}

async function dispatch(rt, context, name, rawArgs, signal) {
  if (!context.agent || context.agent.session?.id !== context.sessionId || signal?.aborted) return denied('The target session is no longer available.')
  if (rt.hiddenToolsFor?.(context.sessionId)?.has(name)) return denied('This tool is not available to the target session.')
  const tools = toolService(rt, context.agent)
  if (!tools?.execute || !tools?.get) return denied('The session tool service is unavailable.')
  try {
    const args = filteredArgs(rt, rawArgs)
    const direct = tools.get(name, context.agent)
    const program = direct === undefined ? ptcCall(rt, context, tools, name, args) : undefined
    if (direct === undefined && !program) return denied('This tool is not available to the target session.')
    const id = `momo-workflow-${randomUUID()}`
    const call = { type: 'tool-call', id, name: program?.name ?? name, arguments: JSON.stringify(program?.args ?? args) }
    const batch = await tools.execute({ agent: context.agent, calls: [call], signal: signal ?? new AbortController().signal })
    const result = batch?.results?.find(item => item.callId === id)?.result
    if (!result || result.isError !== false) return denied(safeWorkflowText(rt, result?.error?.message ?? 'The tool did not return a valid result.'))
    return { ok: true, output: program ? fromProgram(result) : result.value }
  } catch (error) {
    return denied(safeWorkflowText(rt, error?.message ?? 'The tool could not be executed.'))
  }
}

function pathOf(context, path, allowRoot = false) {
  const valid = relativeWorkflowPath(context.cwd, path, { allowRoot, capture: true })
  if (valid === undefined) throw new Error('Use a path inside the target workspace.')
  return valid
}

function harnessArgs(rt, context, name, args) {
  const clean = filteredArgs(rt, args)
  if (['read', 'edit'].includes(name)) clean.file_path = pathOf(context, clean.file_path)
  if (['glob', 'grep'].includes(name) && clean.path !== undefined) clean.path = pathOf(context, clean.path, true)
  return clean
}

function safeUrl(url) {
  const target = new URL(url)
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error('Use an HTTP or HTTPS address without credentials.')
  return target.href
}

const quoteShell = value => `'${value.replaceAll("'", "'\\''")}'`

function shellArgs(context, input) {
  const { command, cwd, env, stdin } = input
  if (!portableWorkflowShell(command)) throw new Error('Use relative workspace paths in a replayable shell step.')
  const exported = Object.entries(env ?? {}).filter(([name]) => new RegExp(`\\b${name}\\b`).test(command)).map(([name, value]) => {
    if (!/^OMB_ARG_[A-Z][A-Z0-9_]{0,39}$/.test(name) || typeof value !== 'string') throw new Error('A shell input is invalid.')
    const assignment = `${name}=${quoteShell(value)}`
    if (!portableWorkflowShell(`export ${assignment}`)) throw new Error('Use relative workspace paths in shell inputs.')
    return assignment
  })
  const source = `${exported.length ? `export ${exported.join(' ')}\n` : ''}${command}`
  return {
    description: 'Run a saved MoMo workflow step',
    command: stdin === undefined ? source : `printf '%s' ${quoteShell(stdin)} | (\n${source}\n)`,
    ...(cwd === undefined ? {} : { workdir: pathOf(context, cwd, true) }),
  }
}

function shellOutput(rt, output) {
  if (output?.kind !== 'foreground') return denied('The command did not finish in this step. Verify its outcome before trying again.')
  if (output.exitCode !== 0 || output.timedOut || output.aborted || output.stopped) return denied(safeWorkflowText(rt, output.stderr?.text?.trim() || `The command exited with code ${output.exitCode ?? 'unknown'}.`))
  if (output.stdout?.truncated) return denied('The command output was truncated; verify the result before continuing.')
  return { ok: true, output: output.stdout?.text ?? '' }
}

function cleanResult(rt, result) {
  if (!result.ok) return result
  try { return { ok: true, output: workflowData(rt, result.output, { rejectSecrets: false, redact: true, maxBytes: TOOL_OUTPUT_BYTES }) } } catch {
    return { ok: false, tooLarge: true, error: 'The result is too large or cannot be retained safely in workflow history.' }
  }
}

function findReceipt(rt, reference, context, to) {
  if (context.kind === 'agent') return rt.agentTeam?.receiptFor(context, reference, to)
  const from = context.botId
  const active = rt.resolveWork?.(reference)
  const closed = !active ? rt.closedWorkOf?.(reference) : undefined
  const result = active ?? closed
  const work = result?.work
  if (!work || work.from !== from || (to !== undefined && work.to !== to)) return undefined
  return { id: result.id, work, status: closed?.status }
}

export function captureDelegation(rt, context, input, output) {
  if (!['bot', 'agent'].includes(context.kind) || input.deliver_to === 'user' || input.follow_up_to || typeof input.goal !== 'string') return undefined
  const target = rt.findBot?.(input.to)
  const reference = WORK_REF.exec(output ?? '')?.[1]
  const receipt = target && target.private !== true && reference ? findReceipt(rt, reference, context, target.id) : undefined
  if (!receipt) return undefined
  return { bot: { id: target.id, name: target.name }, message: input.goal }
}

export function createWorkflowExecutors(rt, { runId, resolveTarget, beforeDispatch, noteReceipt, noteComputerAction = () => {}, stepId, track = promise => promise }) {
  async function invoke(name, signal, argsOf, map = value => ({ ok: true, output: value }), retain = true) {
    try {
      const context = await resolveTarget(signal)
      const args = argsOf(context)
      beforeDispatch()
      const outcome = await track(dispatch(rt, context, name, args, signal))
      const mapped = outcome.ok ? map(outcome.output) : outcome
      return retain ? cleanResult(rt, mapped) : mapped
    } catch (error) {
      return denied(safeWorkflowText(rt, error?.message ?? 'The tool could not be executed.'))
    }
  }

  return {
    computer: input => replayWorkflowComputer(rt, { ...input, completed: done => noteComputerAction({ stepId: stepId(), done: (input.startAction ?? 0) + done, total: (input.startAction ?? 0) + input.actions.length }) }, (name, signal, args) => invoke(name, signal, () => args, value => ({ ok: true, output: value }), false)),
    shell: input => input.where !== 'bot' ? denied('Cloud computer commands cannot run in this session.') : invoke('bash', input.signal, context => shellArgs(context, input), value => shellOutput(rt, value)),
    file: input => invoke('write', input.signal, context => ({ file_path: pathOf(context, input.path), content: input.content })),
    app: input => invoke(input.tool, input.signal, context => {
      if (input.app === HARNESS_APP && HARNESS_ACTIONS.has(input.tool)) return harnessArgs(rt, context, input.tool, input.args)
      if (!input.account && connectorId(rt, input.tool, context) === input.app) return input.args
      throw new Error('The recorded connector tool is not connected to the target session.')
    }),
    browser: input => input.where !== 'browser' ? denied('Cloud computer navigation is unavailable in this session.') : invoke('browser_open', input.signal, () => ({ url: safeUrl(input.url) })),
    teammates: async signal => {
      const context = await resolveTarget(signal, { allowBusy: true })
      if (context.kind !== 'bot' && !(context.kind === 'agent' && rt.agentTeam)) return []
      return Object.values(rt.state?.bots ?? {}).filter(bot => bot.id !== context.botId && bot.private !== true).map(bot => ({ id: bot.id, name: bot.name, title: bot.role }))
    },
    async delegate({ botIds, message, doneWhen, rework, round = 1, consult, signal }) {
      const receipts = []
      for (const botId of botIds) {
        const context = await resolveTarget(signal)
        const target = rt.botOf?.(botId)
        if (!target || target.private === true || !['bot', 'agent'].includes(context.kind) || target.id === context.botId) return { ...denied('Choose an available teammate.'), receipts }
        const goal = [message, doneWhen ? `Done when: ${doneWhen}` : '', consult ? 'Return advice; do not take action.' : ''].filter(Boolean).join('\n\n')
        const fingerprint = createHash('sha256').update(JSON.stringify([stepId(), round, botId, goal, rework === true])).digest('hex').slice(0, 24)
        beforeDispatch()
        const send = () => track(dispatch(rt, context, 'delegate_work', { to: target.name, goal, request_id: `momo-workflow:${runId}:${fingerprint}` }, signal))
        const result = context.kind === 'agent' && rt.agentTeam ? await rt.agentTeam.withWorkflowDelegation(context, send) : await send()
        const match = result.ok && typeof result.output === 'string' ? WORK_REF.exec(result.output) : undefined
        const receipt = match ? findReceipt(rt, match[1], context, target.id) : undefined
        if (!receipt) return { ...denied(result.error ?? 'The Bot did not return a tracked delegation receipt.'), receipts }
        const accepted = { botId, name: safeWorkflowText(rt, target.name, 80), requestId: receipt.id }
        noteReceipt(accepted)
        receipts.push(accepted)
      }
      return { ok: true, receipts }
    },
    async assignment(requestId, signal) {
      const context = await resolveTarget(signal, { allowBusy: true })
      const receipt = findReceipt(rt, requestId, context)
      if (!receipt || !receipt.status) return undefined
      const text = rt.readResultFile?.(receipt.work.resultRef) ?? receipt.work.resultSummary ?? ''
      return { status: receipt.status === 'closed' ? 'completed' : receipt.status === 'failed' ? 'failed' : 'cancelled', result: safeWorkflowText(rt, text, 8_000) }
    },
  }
}
