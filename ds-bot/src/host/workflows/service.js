import { createHash, randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { applyChoices } from '../../shared/workflows/draft-view.js'
import { runRows } from '../../shared/workflows/run-view.js'
import { workflowsEnabled } from '../../shared/workflows/feature.js'
import { draftCapturedWorkflow, previewCapturedWorkflow } from './capture.js'
import { resolveWorkflowContext } from './context.js'
import { applyEdit, editSchema } from './core/edit.js'
import { resumeRun, runArgs, runFrom } from './core/runner.js'
import { isRecord, parseWorkflow, safeWorkflowText, workflowData } from './data.js'
import { createWorkflowExecutors, supportedStep, TOOL_OUTPUT_BYTES } from './replay.js'
import { createWorkflowStore, workflowError } from './store.js'
import { captureWorkflowTurn } from './transcript.js'
import { createWorkflowLifecycle } from './lifecycle.js'
import { installWorkflowChatTools, workflowRunText } from './chat-tools.js'
import { installWorkflowComputerCapture } from './computer-record.js'
import { SOURCE_KIND } from '../constants.js'
import { isScriptWorkflow, SCRIPT_RUNTIME } from '../../shared/workflows/script-definition.js'
import { reconcileScriptCleanup, journalOf, openScriptJobs, runScriptRecord, scriptRunView } from './script-runner.js'
import { createScriptJobs } from './script-jobs.js'
import { serviceOf } from '../services.js'
import { validateScript } from './script-runtime.js'
import { readWorkflowImports, resolveWorkflowImport } from './script-import.js'
import { scriptHistory } from './script-history.js'
import { previewScriptCapabilities } from './script-capabilities.js'

export const WORKFLOW_READS = ['workflow-list', 'workflow-read', 'workflow-run-status', 'workflow-runs', 'workflow-run-events', 'workflow-run-input']
const MARKER = 'momo-saved-workflow'
const DRAFT_TTL = 20 * 60_000
const DRAFT_LIMIT = 48
// Eight bounded teammate replies also appear in the upstream combined text and review detail.
const DELEGATION_RESULT_BYTES = 256 * 1024
// The runner clips handed input to 8,000 characters; eight task checks and JSON escaping add to its byte size.
const INPUT_ENVELOPE_BYTES = 128 * 1024
const TERMINAL = new Set(['done', 'cancelled'])
const LIFECYCLE_ACTIONS = new Set(['fix-preview', 'keep-fix', 'path-preview', 'add-path', 'undo'])
const WRITES = new Set(['preview', 'save', 'script-preview', 'script-edit-preview', 'script-save', 'import-preview', 'rename', 'edit', 'delete', 'restore', 'run', 'resume', 'cancel', ...LIFECYCLE_ACTIONS])
const CONTINUATION_TTL = 24 * 60 * 60_000
const recordDigest = workflow => createHash('sha256').update(JSON.stringify(workflow)).digest('hex')
const notFound = () => workflowError('not-found', 'That workflow is not available here.')
const changed = () => workflowError('conflict', 'The workflow changed. Refresh it and try again.')
const sourceView = source => ({ sessionId: source.sessionId, turn: source.turn, kind: source.kind, botId: source.botId, startedAt: source.startedAt, finishedAt: source.finishedAt })

function safeTitle(rt, raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.trim().length > 120) throw workflowError('invalid', 'Enter a workflow name, up to 120 characters.')
  return workflowData(rt, raw.trim(), { maxBytes: 600 })
}

function publicContext(context) {
  return context ? { sessionId: context.sessionId, kind: context.kind, botId: context.botId, name: context.name, private: context.private, captureSupported: context.captureSupported, busy: context.busy } : undefined
}

function toState(run) {
  return { ...structuredClone(run.state), id: run.id, name: run.title, botId: run.botId ?? run.ownerKey, threadId: run.sessionId, workflow: run.workflow, sha256: run.sha256 }
}

function reasonOf(rt, error, fallback) {
  if (error?.code?.startsWith?.('bot/') || error?.code?.startsWith?.('workflow/')) return safeWorkflowText(rt, error.message)
  return fallback
}

function inputFor(run, type, prompt) {
  const step = run.workflow.steps.find(step => step.id === run.state.waiting?.step || step.id === run.activeStep)
  if (!step) return undefined
  return { type, step: step.id, label: step.label, prompt, ...(type === 'decide' && step.kind === 'decide' ? { cases: step.cases } : {}) }
}

export function createWorkflowService(rt, options = {}) {
  const now = options.now ?? Date.now
  const contextOf = options.resolveContext ?? ((sessionId, opts) => resolveWorkflowContext(rt, sessionId, opts))
  const store = options.store ?? createWorkflowStore(rt.home, () => rt.readOnly?.())
  const capture = options.capture ?? ((context, opts) => captureWorkflowTurn(rt, context, opts))
  const drafts = new Map()
  const active = new Map()
  const bySession = new Map()
  const queued = new Map()
  const jobs = options.jobs ?? createScriptJobs(rt)
  const watchedJobs = new Map()
  const watchedAgents = new Map()
  const jobChecks = new Map()
  const releasedJobs = new Map()
  const idleJobs = new Set()
  const cleanupChecks = new Map()
  let offJobs
  let disposed = false
  const MODEL = Symbol('verified workflow Agent')
  const listeners = new Set()
  const changes = []
  const changedLibrary = () => {
    const failed = () => { try { rt.warn?.('ds-bot: a workflow library change listener failed') } catch {} }
    for (const listener of listeners) {
      try { Promise.resolve(listener()).catch(failed) } catch { failed() }
    }
  }

  function rememberChange(previous, next, context) {
    const token = lifecycle.rememberChange(previous, next, context)
    return typeof token === 'string' ? { token, expiresAt: now() + CONTINUATION_TTL } : token
  }

  function recordChange(next, context, token) {
    const undo = { token, expiresAt: now() + CONTINUATION_TTL }
    changes.unshift({ id: next.id, title: next.title, revision: next.revision, undo, at: now(), turn: turnOf(context), sessionId: context.sessionId, ownerKey: context.ownerKey, scopeKey: context.scopeKey })
    changes.splice(24)
  }

  function turnOf(context) {
    const session = context.agent?.session ?? rt.ctx?.sessions?.get?.(context.sessionId)
    // Read-only UI contexts can observe a persisted Session without a live Agent.
    const turn = rt.live?.get(context.sessionId)?.turn ?? (session ? rt.ctx?.get?.('agents')?.turnBoundaryOf?.(session)?.lastTurn : undefined)
    return Number.isInteger(turn) ? turn : undefined
  }

  function legacyAnchorOf(record) {
    if (record.anchorTurn !== undefined || !Number.isSafeInteger(record.turn) || record.turn < 1) return undefined
    // Recovery can synthesize a wait for a never-executed queue, so waiting alone is not evidence.
    const executed = Object.keys(record.state?.results ?? {}).length > 0 || record.activeStep || record.inFlight || record.learningStops?.length
    return executed ? record.turn : undefined
  }

  function assertEnabled() {
    if (!workflowsEnabled(rt.state?.prefs)) throw workflowError('refused', 'Workflows are turned off. Enable them in General settings.')
  }

  function assertWrite() {
    const error = rt.readOnly?.()
    if (disposed || error !== undefined) throw workflowError('read-only', typeof error === 'string' ? error : 'The workflow library is read-only.')
  }

  async function getContext(sessionId, signal, write = false, required = true, modelAgent) {
    if (sessionId === undefined && !required) return undefined
    try {
      let context = await contextOf(sessionId, { signal, write, modelAgent })
      const inbox = context.agent?.inbox
      if (write && context.agent?.status === 'idle' && !bySession.has(context.sessionId) && typeof inbox?.remove === 'function') {
        // DSH restores queued host messages after a crash; an unissued workflow marker cannot resume its old turn.
        const orphaned = [...(inbox.nextStep ?? []), ...(inbox.nextTurn ?? [])]
          .filter(message => message.source?.kind === MARKER && typeof message.id === 'string' && !queued.has(message.id))
        if (orphaned.length) {
          assertWrite()
          for (const message of orphaned) inbox.remove(message.id)
          context = await contextOf(sessionId, { signal, write, modelAgent })
        }
      }
      return context
    } catch (error) {
      if (!error?.code?.startsWith?.('workflow/')) throw error
      if (!required && ['workflow/ineligible-session', 'workflow/target-unavailable'].includes(error.code)) return undefined
      throw workflowError(error.code === 'workflow/read-only' ? 'read-only' : 'refused', error.message)
    }
  }

  function canRead(item, context) {
    if (!item) return false
    if (context?.ownerKey === item.source.ownerKey) return true
    const privateNow = item.source.botId && rt.botOf?.(item.source.botId)?.private === true
    return item.shared && !item.source.private && !privateNow
  }

  function availability(item, context) {
    if (!workflowsEnabled(rt.state?.prefs)) return 'Workflows are turned off. Enable them in General settings.'
    if (!context) return 'Select an active conversation to run this workflow.'
    if (!context.captureSupported) return 'This local Agent cannot run saved Harness actions.'
    if (context.busy) return 'Wait for the current turn to finish before running the workflow.'
    if (item.status !== 'active') return 'Restore the workflow before running it.'
    if (!isScriptWorkflow(item.workflow) && item.workflow.steps.some(step => !step.when && !supportedStep(rt, step, context))) return 'This workflow includes a tool unavailable in the selected conversation.'
    return undefined
  }

  function itemView(item, context) {
    const runnableReason = availability(item, context)
    const editable = !disposed && rt.readOnly?.() === undefined && Boolean(context?.ownerKey === item.source.ownerKey)
    return { id: item.id, title: item.title, revision: item.revision, sha256: recordDigest(item.workflow), workflow: item.workflow, source: sourceView(item.source), status: item.status, shared: item.shared && !item.source.private && !(item.source.botId && rt.botOf?.(item.source.botId)?.private), createdAt: item.createdAt, updatedAt: item.updatedAt, runnable: runnableReason === undefined && rt.readOnly?.() === undefined, runnableReason, editable }
  }

  function recover(record) {
    if (record.status !== 'running' || active.has(record.id)) return record
    if (isScriptWorkflow(record.workflow)) return { ...record, status: record.inFlight ? 'needs_verification' : 'waiting',
      error: record.inFlight ? { message: 'MoMo closed during an action. Check its outcome before continuing.', step: record.inFlight, canRetry: true } : undefined,
      requiresInput: record.requiresInput ?? { type: record.inFlight ? 'verification' : 'resume', step: record.inFlight, prompt: 'Continue this saved script run.' } }
    const next = record.workflow.steps.find(step => step.id === (record.inFlight ?? record.activeStep))
      ?? record.workflow.steps.find(step => ['handed', 'failed'].includes(record.state.results[step.id]?.state) || !record.state.results[step.id])
    if (record.state.waiting && !record.inFlight && !record.activeStep) return {
      ...record,
      status: record.state.waiting.type === 'failed' ? 'needs_verification' : 'waiting',
      requiresInput: record.requiresInput ?? inputFor(record, record.state.waiting.type, 'This run paused before the app closed. Review the step before continuing.'),
    }
    if (!next) return { ...record, status: 'done', output: [...record.workflow.steps].reverse().map(step => record.state.results[step.id]?.output).find(value => value !== undefined) }
    const error = { message: record.inFlight ? 'MoMo closed while this step was running. Check whether it completed before continuing.' : 'MoMo closed before this saved run finished. Review the step before continuing.', canRetry: true, step: next.id }
    return { ...record, status: 'needs_verification', error, requiresInput: { type: 'verification', step: next.id, label: next.label }, state: { ...record.state, waiting: { step: next.id, type: 'failed' } } }
  }

  function runView(record) {
    const run = recover(record)
    if (isScriptWorkflow(run.workflow)) return scriptRunView(run, legacyAnchorOf(run))
    const observed = new Map(run.workflow.steps.map(step => {
      const result = run.state.results[step.id]
      const current = run.activeStep === step.id && run.status === 'running'
      const state = current ? 'running' : result?.state === 'handed' ? 'waiting' : result?.state
      return [step.id, { ...result, state }]
    }))
    const steps = runRows(run.workflow, observed)
    const { resumeToken: _upstreamToken, ...input } = run.requiresInput ?? {}
    const requiresInput = run.requiresInput?.type === 'teammates'
      ? { ...input, prompt: 'The teammates have the work. Their replies continue this workflow in the same conversation.' }
      : run.requiresInput ? input : undefined
    return { id: run.id, workflowId: run.workflowId, revision: run.revision, title: run.title, sessionId: run.sessionId, turn: run.turn, anchorTurn: run.anchorTurn ?? legacyAnchorOf(run) ?? null, origin: run.origin, sha256: run.sha256, learning: lifecycle.learningView(run), defaults: run.defaults, status: run.status, steps, startedAt: run.startedAt, updatedAt: run.updatedAt, ...(run.error ? { error: run.error } : {}), ...(requiresInput ? { requiresInput } : {}), ...(run.output !== undefined ? { output: run.output } : {}) }
  }

  async function runRecord(entry, runSignal) {
    if (isScriptWorkflow(entry.record.workflow)) return runScriptRecord(rt, entry, { store, now, getContext, assertEnabled, assertWrite, canRead, turnOf, jobs, useShellExecutor: Boolean(options.executors), executors: options.executors ?? createWorkflowExecutors, signal: runSignal })
    const { record, controller } = entry
    const signal = AbortSignal.any([runSignal ?? new AbortController().signal, controller.signal])
    const state = toState(record)
    const pending = new Set()
    const persist = () => {
      assertWrite()
      record.updatedAt = now()
      lifecycle.noteRun(record)
      return store.write('runs', record)
    }
    const saveCheckpoint = next => {
      record.state = { args: next.args, results: next.results, from: next.from, waiting: next.waiting, ...(next.delegation ? { delegation: next.delegation } : {}) }
      record.activeStep = undefined
      record.inFlight = undefined
      persist()
    }
    const resolveTarget = async stepSignal => {
      signal.throwIfAborted()
      assertEnabled()
      const context = await getContext(record.sessionId, stepSignal ?? signal, true)
      assertEnabled()
      if (context.agent !== entry.agent || context.scopeKey !== record.scopeKey || !context.captureSupported) throw workflowError('refused', 'The target session or its workspace changed.')
      const item = store.read('items', record.workflowId)
      if (!canRead(item, context) || item.status !== 'active') throw notFound()
      const turn = turnOf(context)
      record.turn = turn ?? record.turn
      // Library runs are queued before their execution turn exists; keep learning on the current turn.
      if (record.anchorTurn === undefined && Number.isSafeInteger(turn) && turn > 0) {
        record.anchorTurn = entry.legacyAnchorTurn ?? turn
        persist()
      }
      return context
    }
    const beforeDispatch = () => {
      signal.throwIfAborted()
      assertEnabled()
      if (!record.activeStep) throw workflowError('refused', 'This action has no workflow checkpoint.')
      record.inFlight = record.activeStep
      persist()
    }
    const noteReceipt = receipt => {
      if (!record.receipts?.some(item => item.requestId === receipt.requestId)) record.receipts = [...(record.receipts ?? []), receipt]
      persist()
    }
    const noteComputerAction = ({ stepId, done, total }) => {
      if (stepId !== record.activeStep || !Number.isSafeInteger(done) || !Number.isSafeInteger(total) || done < 0 || done > total) throw workflowError('refused', 'The computer action checkpoint is invalid.')
      const previous = record.state.results[stepId]
      record.state.results[stepId] = { ...previous, state: 'handed', detail: { ...previous?.detail, actionsDone: done, actionsTotal: total } }
      persist()
    }
    const track = promise => {
      pending.add(promise)
      void promise.then(() => pending.delete(promise), () => pending.delete(promise))
      return promise
    }
    const exec = (options.executors ?? createWorkflowExecutors)(rt, { runId: record.id, resolveTarget, beforeDispatch, noteReceipt, noteComputerAction, track, stepId: () => record.activeStep })
    const deps = { exec, signal, now, save: saveCheckpoint, events: {
      started: (_id, _name, step) => { record.activeStep = step.id; persist() },
      ended: (_id, _name, step, result) => {
        record.state.results[step.id] = workflowData(rt, result, { rejectSecrets: false, redact: true, maxBytes: step.kind === 'delegate' ? DELEGATION_RESULT_BYTES : TOOL_OUTPUT_BYTES + 12_000 })
        if (result.state !== 'failed') {
          if (record.activeStep === step.id) {
            record.activeStep = undefined
            record.inFlight = undefined
          }
          if (record.state.waiting?.step === step.id) record.state.waiting = undefined
          if (record.state.delegation?.step === step.id) record.state.delegation = undefined
        }
        persist()
      },
    } }
    try {
      await resolveTarget(signal)
      // The upstream runner shares its result table with the durable step handler.
      record.state.results = state.results
      let envelope
      if (entry.action === 'skip' && state.waiting) {
        const at = record.workflow.steps.findIndex(step => step.id === state.waiting.step)
        if (at === -1) throw workflowError('refused', 'The interrupted step is unavailable.')
        let output = entry.response || undefined
        try { if (output !== undefined) output = JSON.parse(output) } catch { /* keep the plain response */ }
        if (output !== undefined) output = workflowData(rt, output, { maxBytes: TOOL_OUTPUT_BYTES })
        delete state.delegation
        const step = record.workflow.steps[at]
        deps.events.ended(record.id, record.title, step, { state: output === undefined ? 'skipped' : 'done', ...(output !== undefined ? { output } : {}) })
        envelope = await runFrom({ ...state, from: at + 1 }, deps)
      } else if (state.waiting) {
        envelope = await resumeRun(state, entry.response, deps)
      } else {
        envelope = await runFrom(state, deps)
      }
      await Promise.allSettled(pending)
      record.requiresInput = undefined
      record.error = undefined
      if (signal.aborted || envelope.status === 'cancelled') {
        record.status = 'cancelled'
        if (record.inFlight) record.error = { message: 'The run stopped during a tool action. Verify its outcome in the target workspace.' }
      } else if (envelope.status === 'needs_input') {
        record.status = 'waiting'
        record.requiresInput = workflowData(rt, envelope.requiresInput, { rejectSecrets: false, redact: true, maxBytes: INPUT_ENVELOPE_BYTES })
      } else if (envelope.ok) {
        record.status = 'done'
        record.output = envelope.output
        record.state.waiting = undefined
        record.state.delegation = undefined
      } else {
        const info = envelope.error
        record.error = { message: safeWorkflowText(rt, info?.message ?? 'The workflow stopped.'), canRetry: true, step: info?.step }
        if (record.state.waiting && record.state.waiting.type !== 'failed') {
          record.status = 'waiting'
          record.requiresInput = inputFor(record, record.state.waiting.type, record.error.message)
        } else if (record.state.waiting || info?.step) {
          record.status = 'needs_verification'
          record.state.waiting ??= { type: 'failed', step: info.step }
          record.requiresInput = inputFor(record, 'verification', 'Check whether the last action completed before continuing.')
        } else record.status = 'failed'
      }
    } catch (error) {
      await Promise.allSettled(pending)
      const step = record.inFlight ?? record.activeStep ?? record.state.waiting?.step
      record.status = signal.aborted ? 'cancelled' : step ? 'needs_verification' : 'failed'
      record.error = { message: reasonOf(rt, error, signal.aborted ? 'The workflow was cancelled.' : 'The workflow could not continue in the target session.'), canRetry: Boolean(step), step }
      if (step && record.status === 'needs_verification') {
        record.state.waiting = { type: 'failed', step }
        record.requiresInput = inputFor(record, 'verification', 'Check the outcome of this step before continuing.')
      }
    } finally {
      record.activeStep = undefined
      record.inFlight = undefined
      if (!disposed && rt.readOnly?.() === undefined) persist()
    }
  }

  function cleanup(entry) {
    queued.delete(entry.markerId)
    if (active.get(entry.record.id) === entry) active.delete(entry.record.id)
    if (bySession.get(entry.record.sessionId) === entry) bySession.delete(entry.record.sessionId)
    watchJobs(entry.record, entry.agent)
    for (const [id, owner] of watchedJobs) if (owner === entry.record.sessionId && id !== entry.record.id) scheduleJobCheck(id)
  }

  function jobContext(record, cleanupOnly = false) {
    return async signal => {
      assertWrite()
      const released = cleanupOnly && releasedJobs.get(record.id)
      if (released?.agent?.session?.id === record.sessionId && released.scopeKey === record.scopeKey) return released
      const context = await getContext(record.sessionId, signal, true)
      if (context.ownerKey !== record.ownerKey || context.scopeKey !== record.scopeKey || !context.captureSupported) throw workflowError('refused', 'The local task owner or workspace changed.')
      return context
    }
  }

  function jobCandidate(record) {
    if (!isScriptWorkflow(record.workflow)) return false
    const tracked = Object.keys(record.jobSlots ?? {}).length || record.state.waiting?.asks?.some(ask => ask.type === 'job')
    if (['cancelled', 'done', 'failed'].includes(record.status)) return record.cleanupPending && (tracked || record.inFlight || releasedJobs.has(record.id))
    if (record.status === 'waiting') return tracked
    // A crash may have committed a tool identity ahead of its lightweight run row.
    return record.status === 'running' && Object.values(record.state.results ?? {}).some(row => row.state === 'running' && ['local.job', 'step.shell'].includes(row.kind))
  }

  function forgetJobs(id) {
    watchedJobs.delete(id)
    watchedAgents.delete(id)
    releasedJobs.delete(id)
  }

  function watchJobs(record, agent) {
    if (disposed || !jobCandidate(record)) { forgetJobs(record.id); return }
    watchedJobs.set(record.id, record.sessionId)
    if (agent) watchedAgents.set(record.id, agent)
    scheduleJobCheck(record.id)
  }

  function subscribeJobs() {
    if (disposed || offJobs) return
    const events = serviceOf(rt.ctx, 'jobs')?.events
    if (!events?.subscribe) return
    offJobs = events.subscribe({ owners: 'all' }, event => {
      if (!['settled','removed'].includes(event.type)) return
      for (const [id, owner] of watchedJobs) if (owner === event.job?.owner) scheduleJobCheck(id)
    })
    for (const run of store.list('runs')) if (!active.has(run.id) && jobCandidate(run)) watchJobs(run)
  }

  function scheduleJobCheck(id) {
    if (disposed || !watchedJobs.has(id) || active.has(id)) return
    const previous = jobChecks.get(id)
    if (previous) { previous.dirty = true; return }
    const check = { dirty: false }
    jobChecks.set(id, check)
    setImmediate(async () => {
      let observed
      try {
        if (disposed || active.has(id)) return
        const record = store.read('runs', id)
        observed = record
        if (!record || !jobCandidate(record)) { forgetJobs(id); return }
        const terminal = ['cancelled', 'done', 'failed'].includes(record.status)
        const resolveTarget = jobContext(record, terminal)
        const context = await resolveTarget()
        if (!watchedAgents.has(id)) watchedAgents.set(id, context.agent)
        if (disposed || active.has(id)) return
        if (terminal) {
          const cleaned = await settleCleanup(record.id)
          if (!cleaned.cleanupPending) forgetJobs(id)
          return
        }
        const calls = openScriptJobs(journalOf(store.scripts.inspect(id).entries))
        if (!calls.length) { forgetJobs(id); return }
        const outcomes = await Promise.all(calls.map(call => jobs.poll(call, { record, resolveTarget })))
        if (record.status !== 'running' && outcomes.every(outcome => outcome.waiting)) return
        if (context.busy) {
          // The settlement can arrive inside the Agent's current tool call. Queue once the owning turn finishes.
          if (!idleJobs.has(id)) {
            idleJobs.add(id)
            void Promise.resolve(context.agent.whenIdle()).then(async () => {
              if (!disposed && !(await resolveTarget()).busy) scheduleJobCheck(id)
            }).catch(() => {}).finally(() => idleJobs.delete(id))
          }
          return
        }
        const fresh = await resolveTarget()
        const current = store.read('runs', id)
        if (disposed || !current || active.has(id) || current.writeSequence !== record.writeSequence || bySession.has(current.sessionId) || fresh.busy || fresh.agent !== context.agent) return
        launch(current, fresh, { automatic: true })
      } catch (error) {
        if (!disposed && observed && ['waiting','running'].includes(observed.status) && !active.has(id) && error?.code === 'workflow/refused') {
          try {
            const current = store.read('runs', id)
            if (current?.writeSequence === observed.writeSequence) {
              const slot = Object.keys(current.jobSlots ?? {})[0] ?? current.inFlight
              current.status = 'needs_verification'
              current.error = { message: safeWorkflowText(rt, error.message), canRetry: true }
              current.requiresInput = { type: 'verification', step: slot, prompt: 'Verify the original local task and its owner before continuing.' }
              current.state.waiting = { type: 'failed', step: slot }
              current.updatedAt = now()
              store.write('runs', current)
              forgetJobs(id)
            }
          } catch { /* A concurrent driver or a read-only library retains its previous record. */ }
        }
      }
      finally {
        jobChecks.delete(id)
        if (check.dirty) scheduleJobCheck(id)
      }
    })
  }

  async function settleCleanup(id, verified = false) {
    const previous = cleanupChecks.get(id)
    const work = Promise.resolve(previous).catch(() => {}).then(async () => {
      const record = store.read('runs', id)
      if (record.cleanupPending && !disposed) await reconcileScriptCleanup(rt, record, { store, now, jobs, resolveTarget: jobContext(record, true),
        verified, cancel: record.status === 'cancelled' || record.cancelRemaining === true })
      return record
    })
    cleanupChecks.set(id, work)
    try { return await work } finally { if (cleanupChecks.get(id) === work) cleanupChecks.delete(id) }
  }

  // Retirement can leave the DSH Agent and its jobs live after the conversation loses its active scope.
  // The lifecycle hook supplies that exact Agent. Use it only for receipt-bound cleanup.
  const offRelease = rt.onSessionReleased?.((sessionId, { agent }) => {
    if (!agent || agent.session?.id !== sessionId || disposed || rt.readOnly?.() !== undefined) return
    const ids = [...watchedJobs].filter(([, owner]) => owner === sessionId).map(([id]) => id)
    const executing = bySession.get(sessionId)
    if (executing?.agent === agent && isScriptWorkflow(executing.record.workflow)) ids.push(executing.record.id)
    for (const id of new Set(ids)) {
      const entry = active.get(id)
      if ((entry && entry.agent !== agent) || (watchedAgents.has(id) && watchedAgents.get(id) !== agent)) continue
      const record = entry?.record ?? store.read('runs', id)
      if (!record || record.sessionId !== sessionId) continue
      releasedJobs.set(id, { agent, sessionId, scopeKey: record.scopeKey })
      if (!['done', 'failed'].includes(record.status)) record.status = 'cancelled'
      record.cancelRemaining = true
      record.cleanupPending = true
      record.requiresInput = undefined
      record.updatedAt = now()
      store.write('runs', record)
      entry?.controller.abort()
      if (queued.has(entry?.markerId)) {
        agent.inbox?.remove?.(entry.markerId)
        cleanup(entry)
      } else if (!entry) watchJobs(record)
    }
  })

  function queueFailure(entry) {
    if (!queued.has(entry.markerId)) return
    cleanup(entry)
    const record = entry.record
    Object.assign(record, entry.prior)
    record.status = entry.controller.signal.aborted ? 'cancelled' : (entry.prior.status ?? 'failed')
    record.error = { message: 'The session could not open a workflow turn.', canRetry: !TERMINAL.has(record.status) && record.status !== 'failed' }
    record.updatedAt = now()
    if (!disposed && rt.readOnly?.() === undefined) store.write('runs', record)
  }

  function launch(record, context, { response = '', action = '', create = false, inline = false, automatic = false, signal } = {}) {
    if (inline) return launchInline(record, context, { response, action, create, signal })
    assertEnabled()
    assertWrite()
    parseWorkflow(rt, record.workflow)
    if (context.busy || bySession.has(context.sessionId)) throw workflowError('conflict', 'Wait for the current conversation action to finish.')
    if (!context.agent?.followup || !context.agent?.whenIdle) throw workflowError('refused', 'The session does not support workflow execution.')
    const marker = createUserMessage({ content: [{ type: 'text', text: 'Run a saved MoMo workflow.' }], source: { kind: MARKER } })
    const prior = { status: create ? undefined : record.status, requiresInput: record.requiresInput, error: record.error }
    const entry = { record, agent: context.agent, response, action, prior, automatic, legacyAnchorTurn: create ? undefined : legacyAnchorOf(record), controller: new AbortController(), markerId: marker.id }
    if (!create) lifecycle.beginContinuation(record, context)
    record.status = 'running'
    record.requiresInput = undefined
    record.error = undefined
    record.updatedAt = now()
    lifecycle.noteRun(record)
    store.write('runs', record, { create })
    queued.set(marker.id, entry)
    active.set(record.id, entry)
    bySession.set(record.sessionId, entry)
    try {
      context.agent.followup(marker)
      void Promise.resolve(context.agent.whenIdle()).then(() => queueFailure(entry), () => queueFailure(entry)).catch(() => {})
    } catch { queueFailure(entry) }
    return runView(record)
  }

  async function launchInline(record, context, { response = '', action = '', create = false, signal } = {}) {
    assertEnabled()
    assertWrite()
    parseWorkflow(rt, record.workflow)
    if (bySession.has(context.sessionId)) throw workflowError('conflict', 'Wait for the current conversation action to finish.')
    const entry = { record, agent: context.agent, response, action, legacyAnchorTurn: create ? undefined : legacyAnchorOf(record), controller: new AbortController() }
    if (!create) lifecycle.beginContinuation(record, context)
    record.status = 'running'
    record.requiresInput = undefined
    record.error = undefined
    record.continuation = undefined
    record.updatedAt = now()
    record.turn = turnOf(context) ?? record.turn
    lifecycle.noteRun(record)
    store.write('runs', record, { create })
    active.set(record.id, entry)
    bySession.set(context.sessionId, entry)
    try { await runRecord(entry, signal) } finally { cleanup(entry) }
    return modelEnvelope(record)
  }

  function modelEnvelope(record) {
    const view = runView(record)
    if (!['waiting', 'needs_verification'].includes(record.status) || record.requiresInput?.type === 'job') return view
    const token = randomUUID()
    record.continuation = { hash: recordDigest(token), expiresAt: now() + CONTINUATION_TTL }
    store.write('runs', record)
    return { ...view, resumeToken: token, ...(view.requiresInput ? { requiresInput: { ...view.requiresInput, resumeToken: token } } : {}) }
  }

  function selectItem(context, args) {
    if (typeof args.id === 'string') {
      const item = store.read('items', args.id)
      if (!canRead(item, context)) throw notFound()
      return item
    }
    const name = typeof args.name === 'string' ? args.name.trim() : ''
    const matches = store.list('items').filter(item => canRead(item, context) && item.status === 'active' && (item.title === name || item.id === name))
    if (matches.length !== 1) throw workflowError('refused', matches.length ? 'More than one workflow has that name. Read the selected workflow by id.' : 'That workflow is not available here.')
    return matches[0]
  }

  async function modelAction(action, args = {}, exec = {}) {
    if (!isRecord(args)) throw workflowError('invalid', 'Invalid workflow tool arguments.')
    await rt.load?.()
    assertEnabled()
    const sessionId = exec.agent?.session?.id
    const signal = exec.signal
    signal?.throwIfAborted()
    const context = await getContext(sessionId, signal, !['list', 'read'].includes(action), true, exec.agent)
    if (!context.agent || context.agent !== exec.agent) throw workflowError('refused', 'This workflow call is not from the current Agent.')
    if (!context.captureSupported) throw workflowError('refused', 'This local Agent cannot run saved Harness actions.')
    const meta = { [MODEL]: { agent: exec.agent, scopeKey: context.scopeKey } }
    const body = { ...args, sessionId }
    if (action === 'propose') return endpoint(args.id ? 'script-edit-preview' : 'script-preview', body, signal, meta)
    if (action === 'resume' || (action === 'read' && typeof args.resume === 'string')) {
      const token = typeof args.resume === 'string' ? args.resume : ''
      const run = token && store.list('runs').find(run => run.sessionId === sessionId && run.ownerKey === context.ownerKey && run.scopeKey === context.scopeKey && run.continuation?.expiresAt > now() && run.continuation.hash === recordDigest(token))
      if (!run) throw workflowError('refused', 'This continuation expired or is not available in this conversation.')
      return endpoint(action === 'read' ? 'run-input' : 'resume', { ...body, runId: run.id }, signal, meta)
    }
    if (action === 'undo') return endpoint('undo', { sessionId, undo: args.undo ?? args.token }, signal, meta)
    if (action === 'list') return endpoint('list', body, signal, meta)
    if (!['read', 'run', 'edit'].includes(action)) throw notFound()
    const item = selectItem(context, args)
    return endpoint(action, { ...body, id: item.id }, signal, meta)
  }

  async function catalogFor(exec = {}) {
    await rt.load?.()
    if (disposed) throw notFound()
    assertEnabled()
    const context = await getContext(exec.agent?.session?.id, exec.signal, false, true, exec.agent)
    exec.signal?.throwIfAborted()
    if (disposed) throw notFound()
    assertEnabled()
    if (!context.agent || context.agent !== exec.agent) throw workflowError('refused', 'This workflow call is not from the current Agent.')
    if (!context.captureSupported) throw workflowError('refused', 'This local Agent cannot run saved Harness actions.')
    const rows = store.catalog ? store.catalog() : store.list('items').map(item => ({ ...item, summary: item.workflow.summary }))
    return { items: rows.filter(item => item.status === 'active' && canRead(item, context))
      .map(item => ({ id: item.id, title: item.title, summary: item.summary, status: item.status })) }
  }

  function continuationMessage(view) {
    return createUserMessage({ content: [{ type: 'text', text: workflowRunText(view) }], source: { kind: 'momo-workflow-continuation' } })
  }

  // Receipt metadata is generated by MoMo delivery. Ordinary text cannot select a run to resume.
  async function teammateContinuations(agent, messages, signal) {
    const replies = new Set(messages.filter(message => message.source?.kind === SOURCE_KIND && message.source.role === 'reply').map(message => message.source.replyTo).filter(Boolean))
    if (!replies.size || bySession.has(agent?.session?.id)) return []
    let context
    try { context = await getContext(agent?.session?.id, signal, true) } catch { return [] }
    if (context.agent !== agent) return []
    const runs = store.list('runs').filter(run => run.sessionId === context.sessionId && run.ownerKey === context.ownerKey && run.scopeKey === context.scopeKey && run.status === 'waiting' && run.state.waiting?.type === 'teammates' && run.state.delegation?.requests?.some(request => replies.has(request.requestId)))
    const handbacks = []
    for (const run of runs) {
      try {
        const view = await launchInline(run, context, { response: 'back', signal })
        handbacks.push(continuationMessage(view))
      } catch { /* the saved manual continuation remains available when a target changes */ }
    }
    return handbacks
  }

  // DSH audits approvals inside a real turn. Consume only our issued inbox message, before any model step.
  async function preStep({ agent, messages = [], signal }, next) {
    const markers = messages.filter(message => message.source?.kind === MARKER)
    if (markers.length === 0) {
      const handbacks = await teammateContinuations(agent, messages, signal)
      const decision = await next()
      return handbacks.length && decision.kind === 'enter' ? { ...decision, messages: [...decision.messages, ...handbacks] } : decision
    }
    const present = messages.filter(message => message.source?.kind !== MARKER)
    const handbacks = []
    for (const marker of markers) {
      const entry = queued.get(marker.id)
      if (!entry || entry.agent !== agent) continue
      if (present.length && !entry.automatic) { queueFailure(entry); continue }
      queued.delete(marker.id)
      try {
        await runRecord(entry, signal)
        if (entry.automatic || ['waiting', 'needs_verification'].includes(entry.record.status)) handbacks.push(continuationMessage(modelEnvelope(entry.record)))
      } finally { cleanup(entry) }
    }
    if (present.length === 0 && handbacks.length === 0) return { kind: 'enter', messages: [] }
    const decision = await next()
    return decision.kind === 'enter' ? { ...decision, messages: [...decision.messages.filter(message => message.source?.kind !== MARKER), ...handbacks] } : decision
  }

  function readRun(context, id) {
    const persisted = store.read('runs', id)
    const run = persisted ?? active.get(id)?.record
    if (!run || run.sessionId !== context.sessionId || run.ownerKey !== context.ownerKey) throw notFound()
    return recover(run)
  }

  async function endpoint(action, body, signal, meta = {}) {
    if (meta.remote || (meta.localUI !== true && !meta[MODEL])) throw workflowError('refused', 'Workflows are available from locally authenticated pages only.')
    if (!WRITES.has(action) && !WORKFLOW_READS.includes(`workflow-${action}`)) throw notFound()
    if (!isRecord(body)) throw workflowError('invalid', 'Invalid workflow request.')
    if (WRITES.has(action)) assertWrite()
    await rt.load?.()
    subscribeJobs()
    signal?.throwIfAborted()
    if (WRITES.has(action) && action !== 'cancel') assertEnabled()
    const requestContext = (write, required) => getContext(body.sessionId, signal, write, required, meta[MODEL]?.agent)
    if (meta[MODEL]) {
      const actor = await requestContext(WRITES.has(action))
      if (actor.agent !== meta[MODEL].agent || actor.scopeKey !== meta[MODEL].scopeKey) throw workflowError('refused', 'This workflow call is not from the current Agent.')
    }
    if (LIFECYCLE_ACTIONS.has(action)) {
      const result = await lifecycle.endpoint(action, body, signal, meta)
      if (['keep-fix', 'add-path', 'undo'].includes(action)) changedLibrary()
      return result
    }
    if (action === 'runs') {
      const context = await requestContext()
      const pendingDrafts = [...drafts.entries()].filter(([, draft]) => draft.modelOrigin && draft.workflow.kind === 'script' && now() - draft.at <= DRAFT_TTL && draft.source.sessionId === context.sessionId && draft.source.ownerKey === context.ownerKey && draft.source.scopeKey === context.scopeKey)
        .map(([draftId, draft]) => ({ draftId, digest: draft.digest, title: draft.title, workflow: draft.workflow, ...draft.capabilities, turn: draft.source.turn, ...(draft.itemId ? { id: draft.itemId, revision: draft.revision } : {}) }))
      return { runs: store.list('runs').filter(run => run.sessionId === context.sessionId && run.ownerKey === context.ownerKey && run.scopeKey === context.scopeKey).map(runView), drafts: pendingDrafts, changes: changes.filter(change => change.sessionId === context.sessionId && change.ownerKey === context.ownerKey && change.scopeKey === context.scopeKey).map(({ sessionId: _session, ownerKey: _owner, scopeKey: _scope, ...view }) => view), context: publicContext(context) }
    }
    if (action === 'run-events') {
      const context = await requestContext()
      const run = readRun(context, body.runId)
      if (!isScriptWorkflow(run.workflow)) throw notFound()
      if (active.has(run.id)) return { events: [], deferred: true }
      return scriptHistory(store, run.id, body)
    }
    if (action === 'run-input') {
      const context = await requestContext()
      const run = readRun(context, body.runId)
      if (!isScriptWorkflow(run.workflow) || run.status !== 'waiting' || active.has(run.id) || run.scopeKey !== context.scopeKey) throw notFound()
      const ask = run.state.waiting?.asks?.[0]
      if (!ask || ask.type === 'job' || body.askId !== ask.slot) throw workflowError('invalid', 'Read the currently displayed script question with its askId.')
      const call = journalOf(store.scripts.inspect(run.id).entries).find(entry => entry.slot === ask.slot)
      if (!call?.waiting || call.ok !== undefined) throw changed()
      return { runId: run.id, askId: ask.slot, request: call.request }
    }
    if (action === 'import-preview') {
      if (meta[MODEL]) throw workflowError('refused', 'Review imported workflows in the local workflow library.')
      const original = resolveWorkflowImport(rt.home, store, { manifestId: body.manifestId, id: body.id }, rt.state?.agents)
      const preview = await endpoint('script-preview', { sessionId: body.sessionId, title: original.title,
        summary: original.workflow.summary, source: original.workflow.source, args: original.workflow.args }, signal, meta)
      resolveWorkflowImport(rt.home, store, { manifestId: body.manifestId, id: body.id }, rt.state?.agents)
      drafts.get(preview.draftId).imported = { manifestId: body.manifestId, id: original.id, revision: original.revision }
      return preview
    }
    if (action === 'script-preview' || action === 'script-edit-preview') {
      const context = await requestContext()
      if (!context.captureSupported) throw workflowError('refused', 'This conversation cannot run local workflows.')
      const previous = action === 'script-edit-preview' ? store.read('items', body.id) : undefined
      if (action === 'script-edit-preview' && (!canRead(previous, context) || previous.source.ownerKey !== context.ownerKey || !isScriptWorkflow(previous.workflow))) throw notFound()
      if (previous && previous.revision !== body.revision) throw changed()
      if (body.runId) {
        const run = readRun(context, body.runId)
        if (run.workflowId !== previous?.id || run.revision !== previous.revision || run.scopeKey !== context.scopeKey) throw changed()
      }
      const workflow = parseWorkflow(rt, { version: 1, kind: 'script', summary: body.summary, args: body.args ?? {}, source: body.source, runtime: SCRIPT_RUNTIME })
      const checked = await validateScript(workflow.source)
      if (!checked.ok) throw workflowError('invalid', checked.error.message)
      signal?.throwIfAborted()
      const fresh = await requestContext()
      assertWrite()
      assertEnabled()
      if (fresh.agent !== context.agent || fresh.scopeKey !== context.scopeKey || fresh.ownerKey !== context.ownerKey) throw workflowError('refused', 'The source conversation changed. Preview the script again.')
      if (previous && store.read('items', previous.id)?.revision !== previous.revision) throw changed()
      const title = safeTitle(rt, body.title ?? previous?.title ?? workflow.summary.slice(0, 120))
      const digest = recordDigest({ workflow, title })
      const at = now()
      for (const [id, draft] of drafts) if (at - draft.at > DRAFT_TTL || drafts.size >= DRAFT_LIMIT) drafts.delete(id)
      const draftId = randomUUID()
      const source = { sessionId: context.sessionId, kind: context.kind, botId: context.botId, ownerKey: context.ownerKey, scopeKey: context.scopeKey, private: context.private, turn: turnOf(context) }
      const capabilities = previewScriptCapabilities(rt, fresh, checked.capabilities ?? [], jobs)
      drafts.set(draftId, { source, workflow, title, digest, at, capabilities, modelOrigin: Boolean(meta[MODEL]), ...(previous ? { itemId: previous.id, revision: previous.revision } : {}) })
      changedLibrary()
      return { draftId, digest, title, workflow, source: sourceView(source), ...capabilities, ...(previous ? { id: previous.id, revision: previous.revision } : {}) }
    }
    if (action === 'script-save') {
      if (meta[MODEL]) throw workflowError('refused', 'Confirm the complete script in the local workflow preview.')
      const context = await requestContext()
      const draft = drafts.get(body.draftId)
      if (!draft || now() - draft.at > DRAFT_TTL || draft.source.sessionId !== context.sessionId || draft.source.ownerKey !== context.ownerKey || draft.source.scopeKey !== context.scopeKey) throw workflowError('refused', 'This preview expired or its source changed. Preview the script again.')
      if (draft.imported) resolveWorkflowImport(rt.home, store, { manifestId: draft.imported.manifestId, id: draft.imported.id }, rt.state?.agents)
      if (draft.digest !== body.digest || (body.title !== undefined && body.title !== draft.title)) throw changed()
      const previous = draft.itemId ? store.read('items', draft.itemId) : undefined
      if (draft.itemId && (!canRead(previous, context) || previous.source.ownerKey !== context.ownerKey || previous.revision !== draft.revision)) throw changed()
      if (context.private && body.shared === true) throw workflowError('refused', 'A private Bot workflow cannot be shared.')
      const at = now()
      const provenance = draft.imported ? { kind: 'imported-script', ...draft.imported } : { kind: 'generated-script', sessionId: context.sessionId, turn: draft.source.turn }
      const item = { ...previous, version: 2, id: previous?.id ?? randomUUID(), revision: (previous?.revision ?? 0) + 1, title: draft.title, workflow: draft.workflow, source: previous?.source ?? draft.source, provenance, status: previous?.status ?? 'active', shared: previous?.shared ?? body.shared === true, createdAt: previous?.createdAt ?? at, updatedAt: at }
      store.write('items', item, { create: !previous })
      drafts.delete(body.draftId)
      const undo = rememberChange(previous ?? null, item, context)
      changedLibrary()
      return { ...itemView(item, context), undo }
    }
    if (action === 'preview') {
      const context = await requestContext()
      let captured
      try { captured = await capture(context, { turn: body.turn, signal }) } catch (error) {
        if (error?.code === 'workflow/no-actions' || (body.localOnly === true && error?.code === 'workflow/unsafe-tool')) return null
        if (error?.code?.startsWith?.('workflow/')) throw workflowError('refused', error.message)
        throw error
      }
      assertWrite()
      assertEnabled()
      const view = body.localOnly === true
        ? { ...draftCapturedWorkflow(rt, context, captured), decisionStatus: 'pending' }
        : await previewCapturedWorkflow(rt, context, captured, { signal })
      if ((await requestContext()).scopeKey !== context.scopeKey) throw workflowError('refused', 'The source session changed. Preview the turn again.')
      assertWrite()
      assertEnabled()
      const created = now()
      for (const [id, draft] of drafts) if (created - draft.at > DRAFT_TTL || drafts.size >= DRAFT_LIMIT) drafts.delete(id)
      const draftId = randomUUID()
      const source = { sessionId: context.sessionId, kind: context.kind, botId: context.botId, ownerKey: context.ownerKey, scopeKey: context.scopeKey, private: context.private, turn: captured.turn, startedAt: captured.startedAt, finishedAt: captured.finishedAt }
      drafts.set(draftId, { source, workflow: view.workflow, at: created })
      return { draftId, source: sourceView(source), ...view }
    }
    if (action === 'save') {
      const context = await requestContext()
      assertWrite()
      assertEnabled()
      const draft = drafts.get(body.draftId)
      if (!draft || now() - draft.at > DRAFT_TTL || draft.source.sessionId !== context.sessionId || draft.source.scopeKey !== context.scopeKey) throw workflowError('refused', 'This preview expired or its source changed. Preview the turn again.')
      const selected = body.choices ? applyChoices(draft.workflow, workflowData(rt, body.choices)) : draft.workflow
      if (selected.error) throw workflowError('invalid', selected.error)
      const workflow = parseWorkflow(rt, body.workflow ?? selected)
      if (context.private && body.shared === true) throw workflowError('refused', 'A private Bot workflow cannot be shared.')
      const at = now()
      const item = { version: 1, id: randomUUID(), revision: 1, title: safeTitle(rt, body.title ?? workflow.summary.slice(0, 120)), workflow, source: draft.source, status: 'active', shared: body.shared === true, createdAt: at, updatedAt: at }
      store.write('items', item, { create: true })
      drafts.delete(body.draftId)
      const undo = rememberChange(null, item, context)
      changedLibrary()
      return { ...itemView(item, context), undo }
    }
    if (['run-status', 'resume', 'cancel'].includes(action)) {
      const context = await requestContext(action === 'resume')
      const run = readRun(context, body.runId)
      if (action === 'run-status') return runView(run)
      assertWrite()
      if (action === 'cancel') {
        if (TERMINAL.has(run.status) || (run.status === 'failed' && isScriptWorkflow(run.workflow) && run.cleanupPending)) {
          if (isScriptWorkflow(run.workflow) && run.cleanupPending && !active.has(run.id)) {
            run.cancelRemaining = true
            store.write('runs', run)
            const settled = await settleCleanup(run.id, body.verified === true)
            watchJobs(settled)
            return runView(settled)
          }
          return runView(run)
        }
        const current = active.get(run.id)
        if (current) {
          if (isScriptWorkflow(current.record.workflow)) {
            current.record.status = 'cancelled'
            current.record.cleanupPending = true
            current.record.updatedAt = now()
            store.write('runs', current.record)
          }
          current.controller.abort()
          if (queued.has(current.markerId) && isScriptWorkflow(current.record.workflow)) {
            current.agent.inbox?.remove?.(current.markerId)
            queued.delete(current.markerId)
            current.record = await settleCleanup(current.record.id)
            cleanup(current)
          }
          return runView(current.record)
        }
        const record = { ...run, status: 'cancelled', requiresInput: undefined, ...(isScriptWorkflow(run.workflow) ? { cleanupPending: true } : {}), updatedAt: now() }
        store.write('runs', record)
        if (isScriptWorkflow(run.workflow)) {
          const settled = await settleCleanup(record.id)
          watchJobs(settled)
          return runView(settled)
        }
        return runView(record)
      }
      if (!['waiting', 'needs_verification'].includes(run.status)) throw workflowError('conflict', 'This run is not waiting for a response.')
      if (run.status === 'waiting' && run.requiresInput?.type === 'job') throw workflowError('refused', 'The local task continues this workflow with its recorded result.')
      if (run.scopeKey !== context.scopeKey || !context.captureSupported) throw workflowError('refused', 'The target workspace of this run changed.')
      const review = run.status === 'needs_verification' || run.state.waiting?.type === 'failed'
      if (review && (body.verified !== true || !['retry', 'skip'].includes(body.action))) throw workflowError('refused', 'Verify the previous action before choosing whether to continue or retry.')
      const response = workflowData(rt, body.response ?? '', { maxBytes: TOOL_OUTPUT_BYTES })
      if (typeof response !== 'string' || (!review && run.requiresInput?.type !== 'resume' && !response.trim())) throw workflowError('invalid', 'Enter a response to continue.')
      if (isScriptWorkflow(run.workflow)) {
        if (review && body.action === 'skip' && !response.trim()) throw workflowError('invalid', 'Supply the verified action result to continue without repeating it.')
        const asks = run.state.waiting?.asks ?? []
        const ask = asks[0]
        if ((body.askId && body.askId !== ask?.slot) || (asks.length > 1 && !body.askId)) throw workflowError('invalid', 'Answer the currently displayed script question with its askId.')
        if (!review && ask?.type === 'decide' && Array.isArray(run.requiresInput?.cases)) {
          if (!run.requiresInput.cases.includes(response)) throw workflowError('invalid', 'Choose one of the saved script cases.')
        } else if (response) {
          let decoded = response
          try { decoded = JSON.parse(response) } catch {}
          workflowData(rt, decoded, { maxBytes: TOOL_OUTPUT_BYTES })
        }
      }
      if (meta[MODEL] && (typeof body.resume !== 'string' || run.continuation?.expiresAt <= now()
        || run.continuation?.hash !== recordDigest(body.resume))) throw workflowError('refused', 'This continuation expired or is not available in this conversation.')
      return launch(run, context, { response, action: review ? body.action : '', inline: Boolean(meta[MODEL]), signal })
    }
    const requireContext = !['list', 'read'].includes(action)
    const resolved = await requestContext(action === 'run', requireContext)
    const context = meta[MODEL] && resolved ? { ...resolved, busy: false } : resolved
    if (action === 'list') return { items: store.list('items').filter(item => canRead(item, context)).map(item => {
      const view = itemView(item, context)
      if (isScriptWorkflow(item.workflow)) {
        const { source: _source, ...summary } = view.workflow
        return { ...view, workflow: summary }
      }
      return view
    }), imports: meta.localUI === true ? readWorkflowImports(rt.home, store, rt.state?.agents) : [], context: publicContext(context) }
    const item = store.read('items', body.id)
    if (!canRead(item, context)) throw notFound()
    if (action === 'read') {
      const related = store.list('runs').filter(run => run.workflowId === item.id && context && run.ownerKey === context.ownerKey)
      const history = related.filter((run, index) => index < 24 || ['running', 'waiting', 'needs_verification'].includes(recover(run).status) || run.cleanupPending)
        .map(run => isScriptWorkflow(run.workflow) ? runView(run) : ({ id: run.id, sessionId: run.sessionId, title: run.title, status: recover(run).status, startedAt: run.startedAt, updatedAt: run.updatedAt }))
      return { ...itemView(item, context), history }
    }
    assertWrite()
    assertEnabled()
    if ((body.revision ?? body.expectedRevision) !== item.revision || (meta[MODEL] && action === 'edit' && body.sha256 !== recordDigest(item.workflow))) throw changed()
    if (action === 'run') {
      const reason = availability(item, context)
      if (reason) throw workflowError('refused', reason)
      const previous = store.list('runs').find(run => run.sessionId === context.sessionId && run.workflowId === item.id && (['running', 'waiting', 'needs_verification'].includes(recover(run).status) || run.cleanupPending))
      if (previous) throw workflowError('conflict', 'Continue or cancel the existing run in Run history first.')
      const provided = workflowData(rt, body.inputs ?? body.args ?? {}, { maxBytes: 48_000 })
      if (!isRecord(provided) || Object.keys(provided).some(key => !Object.hasOwn(item.workflow.args, key))) throw workflowError('invalid', 'This workflow does not define one of the supplied inputs.')
      for (const [key, value] of Object.entries(provided)) {
        const initial = item.workflow.args[key].default
        if (initial !== undefined && initial !== null && (value === null || typeof initial !== typeof value || Array.isArray(initial) !== Array.isArray(value))) throw workflowError('invalid', `Keep the value type for workflow input ${key}.`)
      }
      const args = runArgs(item.workflow, provided)
      if (Object.keys(item.workflow.args).some(key => !Object.hasOwn(args, key))) throw workflowError('invalid', 'Fill in the required workflow inputs.')
      const at = now()
      const run = { version: 1, id: randomUUID(), workflowId: item.id, revision: item.revision, title: item.title, workflow: item.workflow, sha256: recordDigest(item.workflow), sessionId: context.sessionId, ownerKey: context.ownerKey, scopeKey: context.scopeKey, botId: context.botId, status: 'running', startedAt: at, updatedAt: at, turn: turnOf(context), defaults: Object.entries(item.workflow.args).filter(([name, arg]) => !Object.hasOwn(provided, name) && arg.default !== undefined).map(([name, arg]) => ({ name, value: arg.default })), origin: meta[MODEL] ? 'chat' : 'library', state: { args, results: {}, from: 0 } }
      if (isScriptWorkflow(item.workflow)) Object.assign(run, { version: 2, kind: 'script', stateVersion: 1, runtimeBuild: 'psychoscript@0.12.0+momo.1', hostApiVersion: 1, journalVersion: 1, generation: 0, cleanupPending: false, activeMs: 0, replayMs: 0, calls: 0 })
      return launch(run, context, { create: true, inline: Boolean(meta[MODEL]), signal })
    }
    if (context.ownerKey !== item.source.ownerKey) throw workflowError('refused', 'Open this workflow in its owning Bot or workspace to edit it.')
    const record = { ...item, revision: item.revision + 1, updatedAt: now() }
    if (action === 'rename' || (action === 'edit' && body.title !== undefined)) record.title = safeTitle(rt, body.title)
    if (action === 'edit') {
      if (isScriptWorkflow(item.workflow) && (body.edit !== undefined || body.workflow !== undefined)) throw workflowError('refused', 'Preview and confirm a new script revision before saving its contents.')
      if (body.edit !== undefined) {
        const edit = editSchema.safeParse(workflowData(rt, body.edit))
        if (!edit.success) throw workflowError('invalid', 'The workflow edit is invalid.')
        const merged = applyEdit(item.workflow, edit.data)
        if (merged.error) throw workflowError('invalid', merged.error)
        record.workflow = parseWorkflow(rt, merged)
      } else if (body.workflow !== undefined) record.workflow = parseWorkflow(rt, body.workflow)
      if (body.shared !== undefined) {
        if (body.shared && (context.private || item.source.private)) throw workflowError('refused', 'A private Bot workflow cannot be shared.')
        record.shared = body.shared === true
      }
    }
    if (action === 'delete') record.status = 'deleted'
    if (action === 'restore') record.status = 'active'
    store.write('items', record)
    const undo = rememberChange(item, record, context)
    changedLibrary()
    return { ...itemView(record, context), undo }
  }

  function dispose() {
    disposed = true
    offJobs?.()
    offRelease?.()
    releasedJobs.clear()
    watchedAgents.clear()
    idleJobs.clear()
    watchedJobs.clear()
    drafts.clear()
    listeners.clear()
    lifecycle.dispose()
    for (const entry of active.values()) entry.controller.abort()
    queued.clear()
  }

  const lifecycle = createWorkflowLifecycle(rt, { store, now, getContext, capture, assertWrite, assertEnabled, canRead, itemView, onChange: recordChange })
  subscribeJobs()
  return { endpoint, modelAction, catalogFor, preStep, dispose, onChanged: listener => { listeners.add(listener); return () => listeners.delete(listener) } }
}

export function install(rt) {
  const service = createWorkflowService(rt)
  rt.workflows = service
  installWorkflowChatTools(rt, service)
  installWorkflowComputerCapture(rt)
  rt.ctx.effect(() => {
    const off = rt.ctx.on('agent/pre-step', service.preStep, { prepend: true })
    return () => { service.dispose(); off?.() }
  }, 'ds-bot: saved workflows')
}
