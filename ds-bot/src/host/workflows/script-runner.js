import { argEnv } from './core/runner.js'
import { safeWorkflowText, workflowData } from './data.js'
import { runScript } from './script-runtime.js'
import { workflowError } from './store.js'

const textOf = value => typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value)
const valueOf = text => {
  try { return JSON.parse(text) } catch { return text }
}

export function scriptRunView(run, legacyAnchor) {
  return {
    id: run.id, kind: 'script', workflowId: run.workflowId, revision: run.revision, title: run.title,
    sessionId: run.sessionId, turn: run.turn, anchorTurn: run.anchorTurn ?? legacyAnchor ?? null,
    origin: run.origin, sha256: run.sha256, learning: {}, defaults: run.defaults,
    status: run.status, cleanupPending: run.cleanupPending === true,
    totalSteps: run.callCount ?? Object.keys(run.state.results ?? {}).length,
    steps: Object.entries(run.state.results ?? {}).map(([id, result]) => ({ id, ...result })),
    startedAt: run.startedAt, updatedAt: run.updatedAt,
    ...(run.error ? { error: run.error } : {}),
    ...(run.requiresInput ? { requiresInput: run.requiresInput } : {}),
    ...(run.output !== undefined ? { output: run.output } : {}),
  }
}

function resultRow(call) {
  const value = call.value
  const output = value === undefined ? undefined : textOf(value)
  return { label: textOf(call.input?.label ?? call.step ?? call.slot).slice(0, 120), kind: call.kind,
    state: typeof call.ok === 'boolean' ? call.ok ? 'done' : 'failed' : call.waiting ? 'waiting' : 'running',
    ...(output === undefined ? {} : { output: output.slice(0, 600), ...(output.length > 600 ? { outputTruncated: true } : {}) }),
    ...(call.error ? { error: call.error.slice(0, 400) } : {}) }
}

function trimRows(record) {
  const rows = Object.entries(record.state.results)
  let remaining = rows.length - 256
  for (const [id, row] of rows) {
    if (remaining <= 0) break
    if (row.state === 'done' || row.state === 'failed') { delete record.state.results[id]; remaining -= 1 }
  }
}

export function journalOf(entries) {
  const calls = new Map()
  for (const entry of entries) {
    if (entry.event === 'retry') {
      const previous = calls.get(entry.slot)
      if (previous) calls.set(entry.slot, { ...previous, retry: true, waiting: false })
      continue
    }
    if (!entry.slot || !['intent', 'tool-call', 'result', 'waiting'].includes(entry.event)) continue
    calls.set(entry.slot, { ...(entry.event === 'intent' ? {} : calls.get(entry.slot)), ...entry, retry: false })
  }
  return [...calls.values()]
}

export const openScriptJobs = calls => calls.filter(call => !call.retry && typeof call.ok !== 'boolean' &&
  ['local.job', 'step.shell'].includes(call.kind) && (call.rootCallId || call.request?.jobId))

function jobIndex(record, calls) {
  record.jobSlots = Object.fromEntries(openScriptJobs(calls).map(call => [call.slot, call.request?.jobId ?? null]))
}

function committed(rt, result) {
  return result.ok ? { ok: true, value: workflowData(rt, result.output ?? result.value ?? null, { rejectSecrets: false, redact: true, maxBytes: 12 * 1024 }) }
    : { ok: false, error: safeWorkflowText(rt, result.error), ...(result.control ? { control: true } : {}) }
}

export async function reconcileScriptCleanup(rt, record, { store, jobs, resolveTarget, now, verified = false, cancel = false }) {
  const lease = store.scripts.acquire(record.id)
  try {
    const calls = journalOf(lease.load().entries)
    let completion = Math.max(0, ...calls.map(call => call.completion ?? 0))
    const active = new Set()
    for (const call of openScriptJobs(calls)) {
      const result = cancel ? await jobs.cancel(call, { record, resolveTarget }) : await jobs.poll(call, { record, resolveTarget })
      if (result.waiting || (result.needsVerification && !verified)) { active.add(call.slot); continue }
      const fact = result.needsVerification ? { ok: false, error: 'The user verified cancellation of this action.', verified: true } : committed(rt, result)
      lease.append({ event: 'result', slot: call.slot, ...fact, completion: ++completion, waiting: false, ...(result.status ? { jobStatus: result.status } : {}) })
    }
    if (verified) for (const call of calls) {
      if (typeof call.ok === 'boolean' || call.waiting || call.retry || call.rootCallId || active.has(call.slot)) continue
      lease.append({ event: 'result', slot: call.slot, ok: false, verified: true, error: 'The user verified cancellation of this action.', completion: ++completion, waiting: false })
    }
    const saved = journalOf(lease.load().entries)
    jobIndex(record, saved)
    record.inFlightCalls = Object.fromEntries(saved.filter(call => !call.retry && !call.waiting && typeof call.ok !== 'boolean').map(call => [call.slot, true]))
    record.inFlight = Object.keys(record.inFlightCalls)[0]
    record.cleanupPending = Boolean(record.inFlight || Object.keys(record.jobSlots).length)
    for (const call of saved.filter(call => call.ok !== undefined)) record.state.results[call.slot] = resultRow(call)
    trimRows(record)
    record.updatedAt = now()
    store.write('runs', record)
  } finally { lease.release() }
}

function inputView(wait) {
  if (wait.type === 'job') return { type: 'job', step: wait.slot, label: wait.step, prompt: 'The local task is running. Its result will continue this workflow in this conversation.' }
  const request = wait.request
  const prompt = typeof request === 'string' ? request : request?.prompt ?? request?.label ?? 'Continue this workflow.'
  const fullPrompt = textOf(prompt)
  const fullInput = request?.input === undefined ? undefined : textOf(request.input)
  return {
    type: wait.type === 'ai' ? 'ai_step' : wait.type,
    step: wait.slot, askId: wait.slot, label: wait.step, prompt: fullPrompt.slice(0, 8000),
    ...(fullPrompt.length > 8000 ? { promptTruncated: true } : {}),
    ...(request?.cases ? { cases: request.cases } : {}),
    ...(fullInput !== undefined ? { input: fullInput.slice(0, 8000), ...(fullInput.length > 8000 ? { inputTruncated: true } : {}) } : {}),
  }
}

function replayEntry({ slot, step, kind, asked, order, completion, ok, value, error, waiting, request, retry, control }) {
  return { slot, step, kind, asked, order, completion, ok, value, error, waiting, ...(waiting ? { request } : {}), retry, control }
}

export async function runScriptRecord(rt, entry, deps) {
  const { record, controller } = entry
  const { store, now, getContext, assertEnabled, assertWrite, canRead, turnOf } = deps
  const signal = AbortSignal.any([controller.signal, deps.signal ?? new AbortController().signal])
  const pending = new Set()
  let lease
  let completion = 0
  let budgetTimer
  const persist = () => {
    assertWrite()
    record.updatedAt = now()
    store.write('runs', record)
  }
  const answerValue = response => workflowData(rt, valueOf(response), { maxBytes: 12 * 1024 })
  const resolveTarget = async callSignal => {
    callSignal?.throwIfAborted()
    assertEnabled()
    const context = await getContext(record.sessionId, callSignal, true)
    if (context.agent !== entry.agent || context.scopeKey !== record.scopeKey || !context.captureSupported) throw workflowError('refused', 'The script target or its working directory changed.')
    const item = store.read('items', record.workflowId)
    if (!canRead(item, context) || item.status !== 'active') throw workflowError('refused', 'This script is no longer available in the current conversation.')
    record.turn = turnOf(context) ?? record.turn
    if (record.anchorTurn === undefined && Number.isSafeInteger(record.turn) && record.turn > 0) record.anchorTurn = record.turn
    return context
  }
  const track = promise => {
    pending.add(promise)
    promise.then(() => pending.delete(promise), () => pending.delete(promise))
    return promise
  }

  try {
    lease = store.scripts.acquire(record.id)
    const saved = lease.load()
    let journal = journalOf(saved.entries)
    completion = Math.max(0, ...journal.map(call => call.completion ?? 0))
    const previousWait = record.state.waiting
    const previous = journal.find(call => call.slot === previousWait?.step)
    const poll = async call => {
      const result = await deps.jobs.poll(call, { record, resolveTarget, signal })
      if (result.waiting) {
        if (!call.waiting) lease.append({ event: 'waiting', slot: call.slot, waiting: true, request: result.request })
      } else if (!result.needsVerification) lease.append({ event: 'result', slot: call.slot, ...committed(rt, result), completion: ++completion, waiting: false })
      return result
    }
    // Commit the answer or verified resolution of its exact slot before observing any other unknown outcome.
    // If the selected job became observable in the meantime, its actual receipt takes precedence.
    let checked
    if (entry.action && previous && typeof previous.ok !== 'boolean') {
      const tracked = openScriptJobs([previous]).length > 0
      if (tracked) checked = previous.slot
      const outcome = tracked ? await poll(previous) : undefined
      if (!tracked || outcome.needsVerification) {
        if (entry.action === 'retry') lease.append({ event: 'retry', slot: previous.slot, at: now() })
        else lease.append({ event: 'result', slot: previous.slot,
          ...(entry.response ? { ok: true, value: answerValue(entry.response) } : { ok: false, error: 'This action was skipped without a result. Supply its result or revise the script to handle this case.' }),
          completion: ++completion, waiting: false, verified: true })
      }
    } else if (previousWait?.asks?.length && entry.response && typeof previous?.ok !== 'boolean' && ['ask.ai', 'ask.decide'].includes(previous?.kind)) {
      const wait = previousWait.asks[0]
      const value = wait.type === 'decide' ? workflowData(rt, entry.response, { maxBytes: 12 * 1024 }) : answerValue(entry.response)
      const request = previous.request ?? wait.request
      if (wait.type === 'decide' && Array.isArray(request?.cases) && !request.cases.includes(value)) throw workflowError('invalid', 'Choose one of the saved script cases.')
      lease.append({ event: 'result', slot: wait.slot, ok: true, value, completion: ++completion, waiting: false })
    }
    for (const call of openScriptJobs(journal)) {
      if (call.slot === checked) continue
      const result = await poll(call)
      if (result.needsVerification) {
        record.inFlight = call.slot
        throw Object.assign(new Error(result.error), { kind: 'NeedsVerification' })
      }
    }
    journal = journalOf(lease.load().entries)
    record.state.results = Object.fromEntries(journal.map(call => [call.slot, resultRow(call)]))
    record.callCount = Math.max(0, ...journal.map(call => call.order ?? 0))
    trimRows(record)
    record.inFlightCalls = Object.fromEntries(journal.filter(call => call.ok === undefined && !call.waiting).map(call => [call.slot, true]))
    record.inFlight = Object.keys(record.inFlightCalls)[0]
    const denied = journal.find(call => call.control)
    if (denied) throw Object.assign(new Error(denied.error), { kind: 'WorkflowControl' })
    const exec = deps.executors(rt, { runId: record.id, resolveTarget, beforeDispatch: () => signal.throwIfAborted(), stepId: () => record.activeStep, noteReceipt: () => {}, track, strict: true })
    const finish = (call, result) => {
      const event = { event: 'result', slot: call.slot, ...result, completion: ++completion, waiting: false }
      lease.append(event)
      delete record.inFlightCalls?.[call.slot]
      record.inFlight = Object.keys(record.inFlightCalls ?? {})[0]
      record.state.results[call.slot] = resultRow({ ...call, ...result })
      trimRows(record)
      persist()
      return event
    }
    const invoke = async (call, callSignal) => {
      await resolveTarget(callSignal)
      record.calls = (record.calls ?? 0) + 1
      persist()
      const input = workflowData(rt, call.input, { maxBytes: 192 * 1024 })
      if (input?.where === 'vm') throw workflowError('refused', 'Choose the local execution environment for this workflow.')
      lease.append({ event: 'intent', ...call, input })
      record.activeStep = call.slot
      record.inFlightCalls = { ...record.inFlightCalls, [call.slot]: true }
      record.inFlight = call.slot
      record.state.results[call.slot] = { label: textOf(input?.label ?? call.step).slice(0, 120), kind: call.kind, state: 'running' }
      record.callCount = Math.max(record.callCount ?? 0, call.order)
      persist()
      if (call.kind === 'ask.ai' || call.kind === 'ask.decide') {
        if (call.kind === 'ask.decide' && (!Array.isArray(input?.cases) || !input.cases.length || input.cases.length > 40 || input.cases.some(value => typeof value !== 'string' || !value.trim() || value.length > 120))) {
          return finish(call, { ok: false, error: 'A decision needs 1 to 40 nonempty text choices of at most 120 characters each.' })
        }
        lease.append({ event: 'waiting', slot: call.slot, waiting: true, request: input })
        delete record.inFlightCalls[call.slot]
        record.inFlight = Object.keys(record.inFlightCalls)[0]
        record.state.results[call.slot].state = 'waiting'
        persist()
        return { waiting: true, request: input }
      }
      const common = { ...input, signal: callSignal, env: argEnv(record.state.args), maxBytes: 12 * 1024 }
      let result
      if (call.kind === 'step.file') result = await exec.file({ ...common, content: textOf(input.content) })
      else if (call.kind === 'step.shell' && deps.useShellExecutor) result = await exec.shell({ ...common, where: 'bot', tool: input.shell ?? input.tool ?? 'shell', command: textOf(input.command) })
      else if (call.kind === 'step.app') result = await exec.app({ ...common, args: input.args ?? {} })
      else if (call.kind === 'step.browser') result = await exec.browser({ ...common, where: 'browser' })
      else if (['local.job', 'step.shell'].includes(call.kind) && deps.jobs) result = await deps.jobs.start(call, common, { record, lease, resolveTarget })
      else throw workflowError('refused', 'This local workflow operation is unavailable.')
      if (result.waiting) {
        lease.append({ event: 'waiting', slot: call.slot, waiting: true, request: result.request })
        record.jobSlots = { ...record.jobSlots, [call.slot]: result.request.jobId }
        delete record.inFlightCalls[call.slot]
        record.inFlight = Object.keys(record.inFlightCalls)[0]
        record.state.results[call.slot].state = 'waiting'
        persist()
        return result
      }
      if (result.needsVerification) throw Object.assign(new Error(result.error), { kind: 'NeedsVerification' })
      const final = finish(call, committed(rt, result))
      if (result.control) throw Object.assign(new Error(result.error), { kind: 'WorkflowControl' })
      return final
    }
    await resolveTarget(signal)
    const initialMetrics = { activeMs: record.activeMs ?? 0, replayMs: record.replayMs ?? 0, calls: record.calls ?? 0 }
    const runtimeJournal = journal.map(replayEntry)
    const started = performance.now()
    const reserveTime = () => {
      record.activeMs = initialMetrics.activeMs + Math.max(1, Math.ceil((performance.now() - started) / 1000)) * 1000
      persist()
    }
    reserveTime()
    budgetTimer = setInterval(() => { try { reserveTime() } catch { controller.abort() } }, 1000)
    budgetTimer.unref?.()
    const outcome = await runScript({ source: record.workflow.source, args: record.state.args, snapshot: record.runtimeBuild === 'psychoscript@0.12.0+momo.1' ? saved.snapshot : undefined, journal: runtimeJournal, signal, invoke: (call, callSignal) => track(invoke(call, callSignal)), metrics: initialMetrics })
    clearInterval(budgetTimer)
    await Promise.allSettled(pending)
    record.activeMs = Math.max(initialMetrics.activeMs, outcome.metrics?.activeMs ?? initialMetrics.activeMs + Math.ceil(performance.now() - started))
    for (const key of ['replayMs', 'calls']) record[key] = Math.max(record[key] ?? 0, outcome.metrics?.[key] ?? 0)
    record.activeStep = undefined
    record.requiresInput = undefined
    record.error = undefined
    if (signal.aborted || record.status === 'cancelled' || outcome.status === 'cancelled') record.status = 'cancelled'
    else if (outcome.status === 'waiting') {
      record.status = 'waiting'
      const asks = [...outcome.waiting.filter(wait => wait.type !== 'job'), ...outcome.waiting.filter(wait => wait.type === 'job')]
      record.state.waiting = { asks: asks.map(({ request: _request, ...identity }) => identity), step: asks[0]?.slot, type: asks[0]?.type }
      record.requiresInput = inputView(asks[0])
      persist()
      if (outcome.snapshot) Object.assign(record, lease.checkpoint(outcome.snapshot))
    } else if (outcome.status === 'done') {
      record.status = 'done'
      try {
        record.output = workflowData(rt, outcome.output ?? null, { rejectSecrets: false, redact: true, maxBytes: 12 * 1024 })
      } catch (error) {
        record.status = 'failed'
        record.error = { message: safeWorkflowText(rt, error?.message ?? 'The final result cannot be saved.'), canRetry: false }
      }
      record.state.waiting = undefined
    } else {
      const unresolved = journalOf(lease.load().entries).find(call => call.ok === undefined && !call.waiting && !call.retry)
      const uncertain = outcome.error?.kind === 'NeedsVerification' || Boolean(unresolved)
      record.status = uncertain ? 'needs_verification' : 'failed'
      record.error = { message: safeWorkflowText(rt, outcome.error?.message ?? 'The script stopped.'), canRetry: uncertain }
      if (uncertain) {
        record.state.waiting = { type: 'failed', step: unresolved?.slot }
        record.requiresInput = { type: 'verification', step: unresolved?.slot, label: unresolved?.step, prompt: 'Check the actual outcome before retrying or skipping this action.' }
      }
    }
  } catch (error) {
    await Promise.allSettled(pending)
    let uncertainSlot = record.inFlight
    if (!uncertainSlot && lease) {
      try { uncertainSlot = journalOf(lease.load().entries).find(call => typeof call.ok !== 'boolean' && !call.waiting && !call.retry)?.slot } catch { /* retain the control record's evidence */ }
    }
    record.status = signal.aborted || record.status === 'cancelled' ? 'cancelled' : uncertainSlot && error.kind !== 'WorkflowControl' ? 'needs_verification' : 'failed'
    record.inFlight = uncertainSlot
    record.error = { message: safeWorkflowText(rt, error?.message ?? 'The script could not continue.'), canRetry: record.status === 'needs_verification' }
    record.requiresInput = record.status === 'needs_verification' ? { type: 'verification', step: record.inFlight, prompt: 'Verify the last action and the saved run before continuing.' } : undefined
    record.state.waiting = record.requiresInput ? { type: 'failed', step: record.inFlight } : undefined
  } finally {
    clearInterval(budgetTimer)
    if (lease) { try { jobIndex(record, journalOf(lease.load().entries)) } catch { /* keep existing cleanup evidence */ } }
    record.cleanupPending = pending.size > 0 || Object.keys(record.inFlightCalls ?? {}).length > 0 || Object.keys(record.jobSlots ?? {}).length > 0
    if (record.status === 'cancelled') record.requiresInput = undefined
    try { persist() } finally { lease?.release() }
  }
}
