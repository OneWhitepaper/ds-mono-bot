import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { posix, win32 } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { serviceOf } from '../services.js'
import { relativeWorkflowPath, safeWorkflowText, workflowData } from './data.js'
import { dispatch, hasReservedWorkflowOptions, shellArgs, TOOL_OUTPUT_BYTES, workflowToolService } from './replay.js'

const halted = error => ({ ok: false, control: true, error })
const uncertain = error => ({ ...halted(error), needsVerification: true })
const shellNames = ['bash', 'pwsh']
const hasBackground = definition => definition?.parameters?.properties?.run_in_background?.type === 'boolean'
const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 256
const jobsOf = (rt, context) => serviceOf(context.agent?.ctx, 'jobs') ?? serviceOf(rt.ctx, 'jobs')

function shellCapability(rt, context, preferred, background, atDispatch = false) {
  const unavailable = reason => ({ available: false, reason })
  if (!context?.agent || context.agent.session?.id !== context.sessionId) return unavailable('The target Agent is unavailable.')
  if (preferred !== undefined && !shellNames.includes(preferred)) return unavailable('Choose Bash or PowerShell for this workflow.')
  const tools = workflowToolService(rt, context.agent)
  if (!tools?.get || !tools.execute || !tools.guard || !rt.ctx?.on) return unavailable('The target session cannot track local shell execution.')
  if (background) {
    const jobs = jobsOf(rt, context)
    if (!jobs?.get || !jobs.readAt || !jobs.kill) return unavailable('The target session has no local job service.')
  }
  const hidden = rt.hiddenToolsFor?.(context.sessionId)
  const agent = context.agent
  const candidates = preferred ? [preferred] : process.platform === 'win32' ? ['pwsh', 'bash'] : shellNames
  for (const name of candidates) {
    if (hidden?.has(name)) continue
    const direct = tools.get(name, agent)
    const ptc = !direct && !hidden?.has('run_code') && tools.get('run_code', agent) &&
      (agent.ctx?.get?.('ptcRuntime') ?? rt.ctx?.get?.('ptcRuntime'))?.language === 'typescript'
    const program = ptc && rt.codeModeRegistryFor?.(agent)?.program
    const definition = direct ?? (program ? program.bindings(agent).find(tool => tool.name === name) : undefined)
    if (definition && (!background || hasBackground(definition))) return { available: true, shell: name }
    // For a DSH-owned PTC root only the actual nested execution exposes its binding schema.
    // The pre-execute hook and guard validate it before the command. Never promise it in preview.
    if (ptc && !program) {
      if (atDispatch) return { available: true, shell: name }
      return unavailable('The session exposes only its program entry. Its shell binding and background support must be checked at dispatch.')
    }
  }
  return unavailable(background ? 'The session does not advertise a Bash or PowerShell tool with background job support.' : 'The requested shell is unavailable in the current session.')
}

function contextFor(record, target) {
  if (!target?.agent || target.sessionId !== record.sessionId || target.agent.session?.id !== record.sessionId ||
      target.scopeKey !== record.scopeKey) throw new Error('The workflow owner or working directory changed.')
}

async function localWorkdir(rt, target, workdir) {
  if (workdir === undefined) return '.'
  const api = /^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(target.cwd) ? win32 : posix
  const canonical = rt.real ?? realpath
  const [root, directory] = await Promise.all([canonical(target.cwd), canonical(api.resolve(target.cwd, workdir))])
  const relative = relativeWorkflowPath(root, directory, { allowRoot: true, capture: true })
  if (relative === undefined) throw new Error('Use a working directory inside the current workspace.')
  return relative
}

function shellResult(rt, request, result) {
  if (result.sandbox?.denied || result.sandbox?.runnerFailed) return halted('The session sandbox blocked the command.')
  if (result.stopped || result.aborted) return halted('The command was stopped.')
  if (result.timedOut || result.signal || !Number.isSafeInteger(result.exitCode)) return uncertain('The command has no confirmed final exit code.')
  if (result.stdout?.truncated || result.stderr?.truncated || typeof result.stdout?.text !== 'string' || typeof result.stderr?.text !== 'string') return uncertain('The complete command output is unavailable.')
  if (result.exitCode !== 0) return { ok: false, exitCode: result.exitCode, error: safeWorkflowText(rt, `The command exited with code ${result.exitCode}.${result.stderr.text.trim() ? ' ' + result.stderr.text.trim() : ''}`) }
  try {
    const output = request.kind === 'step.shell' ? result.stdout.text : {
      ...(request.jobId ? { jobId: request.jobId } : {}), exitCode: result.exitCode, stdout: result.stdout.text, stderr: result.stderr.text,
    }
    return { ok: true, output: workflowData(rt, output, { redact: true, rejectSecrets: false, maxBytes: TOOL_OUTPUT_BYTES }) }
  } catch { return uncertain('The command output is too large to retain safely.') }
}

async function registration(rt, target, request, signal) {
  if (!validId(request.callId) || !validId(request.rootCallId)) return undefined
  const matches = ({ type, data }) => type === 'job/registered' && data?.owner === request.sessionId &&
    data.kind === request.shell && data.toolCall?.callId === request.callId && data.toolCall.rootCallId === request.rootCallId
  const session = target.agent.session
  if (session.readEvents && Number.isSafeInteger(session.seq) && Number.isSafeInteger(session.inheritedEventCount)) {
    const exact = Number.isSafeInteger(request.registeredSeq)
    const from = exact ? request.registeredSeq : Math.max(request.fromSeq ?? 0, session.inheritedEventCount)
    const end = exact ? from + 1 : session.seq
    if (from < session.inheritedEventCount || end > session.seq) return undefined
    let found
    for (let offset = from; offset < end; offset += 128) {
      signal?.throwIfAborted()
      const page = await session.readEvents(offset, Math.min(offset + 128, end))
      for (const event of page) {
        if (!matches(event)) continue
        if (found) return undefined
        found = event
      }
    }
    return found
  }
  const query = serviceOf(target.agent.ctx, 'sessionQuery') ?? serviceOf(rt.ctx, 'sessionQuery')
  const observation = await query?.observeSession?.(target.sessionId, { signal, projectionMode: 'none' })
  try {
    if (observation?.header?.id !== target.sessionId || !Number.isSafeInteger(observation.inheritedEventCount)) return undefined
    const receipts = observation.events.slice(observation.inheritedEventCount).filter(matches)
    if (receipts.length === 1) return receipts[0]
  } finally { observation?.[Symbol.dispose]?.() }
}

export function createScriptJobs(rt) {
  function capability(context, shell) {
    try { return shellCapability(rt, context, shell, true) }
    catch { return { available: false, reason: 'The session tool registry is unavailable.' } }
  }

  async function start(call, input, { record, lease, resolveTarget }) {
    const background = call.kind === 'local.job'
    if ((!background && call.kind !== 'step.shell') || hasReservedWorkflowOptions(input) ||
        (input.where !== undefined && !['bot', 'local'].includes(input.where))) return halted('Use the local workflow shell options.')
    let request, gateFailure
    try {
      const target = await resolveTarget(input.signal)
      contextFor(record, target)
      const preferred = input.shell ?? (input.tool !== 'shell' ? input.tool : undefined)
      const selection = shellCapability(rt, target, preferred, background, true)
      if (!selection.available) return halted(selection.reason)
      const shell = selection.shell
      const args = shellArgs(target, input, shell)
      const workdir = await localWorkdir(rt, target, args.workdir)
      if (args.workdir !== undefined) args.workdir = workdir
      if (input.timeoutMs !== undefined) {
        if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1) return halted('Use a positive shell timeout.')
        args.timeoutMs = input.timeoutMs
      }
      request = {
        kind: call.kind, slot: call.slot, runId: record.id, sessionId: record.sessionId, scopeKey: record.scopeKey,
        shell, commandDigest: createHash('sha256').update(JSON.stringify(args)).digest('hex'), workdir,
        ...(Number.isSafeInteger(target.agent.session.seq) ? { fromSeq: target.agent.session.seq } : {}),
      }
      const appendIdentity = () => lease.append({ event: 'tool-call', ...request })
      const prepare = ({ id, program, args: toolArgs, tools }) => {
        request.rootCallId = id
        if (!program) request.callId = id
        appendIdentity()
        const admitted = new Set()
        const deny = reason => { gateFailure = reason; return { kind: 'deny', reason } }
        const off = rt.ctx.on('tools/pre-execute', async (exec, next) => {
          if (exec.rootCallId !== id) return next()
          if (exec.environment || exec.agent !== target.agent || exec.signal.aborted || admitted.has(exec.callId)) return deny('The local shell target or invocation changed.')
          try {
            const current = await resolveTarget(exec.signal)
            contextFor(record, current)
            if (current.agent !== target.agent || rt.hiddenToolsFor?.(record.sessionId)?.has(shell)) return deny('The local shell is unavailable to the workflow owner.')
            if (exec.name === shell) {
              if (!isDeepStrictEqual(exec.arguments, toolArgs) || (background && !hasBackground(exec.schema ?? exec.definition)) ||
                  (program && (request.callId || exec.callId === id)) || (!program && exec.callId !== id)) return deny('The workflow shell binding or invocation changed.')
              if (program) { request.callId = exec.callId; appendIdentity() }
            } else if (!program || exec.name !== 'run_code' || exec.callId !== id) return deny('The shell program attempted an unexpected call.')
            admitted.add(exec.callId)
          } catch (error) { return deny(safeWorkflowText(rt, error?.message ?? 'The workflow call identity could not be recorded.')) }
          return next()
        }, { prepend: true })
        // A policy middleware can short-circuit pre-execute. Guards still run after approval.
        let unguard
        try {
          unguard = tools.guard(exec => exec.rootCallId === id && (!admitted.has(exec.callId) || exec.environment ||
            exec.agent !== target.agent || exec.signal.aborted || rt.hiddenToolsFor?.(record.sessionId)?.has(shell))
            ? 'The local workflow shell invocation is no longer authorized.' : undefined)
        } catch (error) { off(); throw error }
        return () => { unguard(); off() }
      }
      const verifyDirectory = async signal => {
        const current = await resolveTarget(signal)
        if (workdir !== await localWorkdir(rt, current, args.workdir)) throw new Error('The local task working directory changed during approval.')
        return current
      }
      const result = await dispatch(rt, target, shell, args, input.signal, { strict: true, background, prepare, resolveTarget: verifyDirectory })
      if (gateFailure) return halted(gateFailure)
      if (!result.ok) return result
      const value = result.output
      if (value?.kind === 'foreground') return shellResult(rt, request, value)
      if (!['background', 'promoted'].includes(value?.kind) || !validId(value.jobId) || !validId(request.callId)) return uncertain('The shell did not return a verifiable task identity.')
      const event = await registration(rt, target, request, input.signal)
      if (event?.data.jobId !== value.jobId) return uncertain('The returned task id does not match its original shell registration.')
      return { waiting: true, request: { ...request, jobId: value.jobId, ...(Number.isSafeInteger(event.seq) ? { registeredSeq: event.seq } : {}) } }
    } catch (error) { return { ...halted(safeWorkflowText(rt, error?.message ?? 'The shell is unavailable.')), ...(request?.callId ? { needsVerification: true } : {}) } }
  }

  async function inspect(wait, { record, resolveTarget, signal }, cancel) {
    try {
      const target = await resolveTarget(signal)
      contextFor(record, target)
      const request = wait.request ?? wait
      if (!request.slot || (wait.slot && request.slot !== wait.slot) || request.runId !== record.id ||
          request.scopeKey !== target.scopeKey || request.sessionId !== target.sessionId ||
          !shellNames.includes(request.shell) || !validId(request.callId) || !validId(request.rootCallId)) {
        return uncertain('The workflow task ownership or call identity cannot be verified.')
      }
      const event = await registration(rt, target, request, signal)
      const id = event?.data.jobId
      if (!validId(id) || (request.jobId !== undefined && request.jobId !== id)) return uncertain('The original task registration cannot be verified.')
      const current = await resolveTarget(signal)
      contextFor(record, current)
      if (current.agent !== target.agent) return uncertain('The original task owner changed during verification.')
      const jobs = jobsOf(rt, target)
      const job = jobs?.get(id, target.sessionId)
      if (job?.owner !== target.sessionId || job.id !== id || job.kind !== request.shell) return uncertain('The original task is unavailable to this session. Verify its outcome.')
      const receipt = { kind: request.kind, slot: request.slot, runId: request.runId, sessionId: request.sessionId, scopeKey: request.scopeKey,
        shell: request.shell, commandDigest: request.commandDigest, workdir: request.workdir, rootCallId: request.rootCallId, callId: request.callId, jobId: id,
        ...(Number.isSafeInteger(event.seq) ? { registeredSeq: event.seq } : {}) }
      if (['running', 'stopping'].includes(job.status)) {
        if (cancel && job.status === 'running') await jobs.kill(id, target.sessionId, 'cancelled by the user')
        return { waiting: true, request: receipt }
      }
      if (job.status === 'killed') return { ...halted('The local task was stopped.'), status: job.status, jobId: id }
      // Shell producers append confinement facts to JobView.detail; the ring contains only process output.
      if (/\bsandbox\b/i.test(job.detail ?? '')) return halted('The session sandbox blocked the command.')
      if (job.status !== 'completed' || !Number.isSafeInteger(job.exitCode)) return uncertain(safeWorkflowText(rt, job.detail || 'The local task has no confirmed final exit code.'))
      if (job.output?.earliest !== 0 || !Number.isSafeInteger(job.output.total) || job.output.total > TOOL_OUTPUT_BYTES) return uncertain('The complete local task output cannot be retained.')
      const read = jobs.readAt(id, 0, target.sessionId)
      if (!read || read.lossy || read.next !== job.output.total || !Array.isArray(read.chunks)) return uncertain('The local task output is incomplete.')
      let stdout = '', stderr = '', cursor = 0
      for (const chunk of read.chunks) {
        if (chunk.gapBefore || chunk.at !== cursor || typeof chunk.text !== 'string') return uncertain('The local task output is incomplete.')
        cursor += Buffer.byteLength(chunk.text)
        if (chunk.channel === 'stderr') stderr += chunk.text
        else if (chunk.channel !== 'log') stdout += chunk.text
      }
      if (cursor !== read.next) return uncertain('The local task output is incomplete.')
      return shellResult(rt, receipt, { exitCode: job.exitCode, stdout: { text: stdout }, stderr: { text: stderr } })
    } catch (error) { return uncertain(safeWorkflowText(rt, error?.message ?? 'The local task cannot be verified.')) }
  }

  return { capability, foregroundCapability: (context, shell) => shellCapability(rt, context, shell, false),
    start, poll: (wait, deps) => inspect(wait, deps, false), cancel: (wait, deps) => inspect(wait, deps, true) }
}
