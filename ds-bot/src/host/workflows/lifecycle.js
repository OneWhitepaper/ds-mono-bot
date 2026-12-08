// Learning and single-use edit undo adapt OpenMausBot routes.ts/edit.ts/store.ts at f146eefb.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
// MoMo binds evidence to saved run checkpoints and public DSH capture, rather than chat text containing a run id.
import { createHash, randomUUID } from 'node:crypto'
import { applyChoices } from '../../shared/workflows/draft-view.js'
import { caseOf } from '../../shared/workflows/format.js'
import { draftCapturedWorkflow } from './capture.js'
import { applyEdit } from './core/edit.js'
import { insertFix } from './core/learning.js'
import { isRecord, parseWorkflow, workflowData } from './data.js'
import { workflowError } from './store.js'
import { isScriptWorkflow } from '../../shared/workflows/script-definition.js'

const DRAFT_TTL = 20 * 60_000
const UNDO_TTL = 24 * 60 * 60_000
const CACHE_LIMIT = 48
const digest = value => createHash('sha256').update(JSON.stringify(value) ?? 'undefined').digest('hex')
const changed = () => workflowError('conflict', 'The workflow changed. Preview the correction again.')
const unavailable = () => workflowError('not-found', 'That workflow or run is not available in this conversation and workspace.')
const sourceView = source => ({ sessionId: source.sessionId, turn: source.turn, startedAt: source.startedAt, finishedAt: source.finishedAt,
  ...(source.firstSeq !== undefined ? { firstSeq: source.firstSeq, lastSeq: source.lastSeq } : {}), ...(source.fragment ? { fragment: source.fragment } : {}) })
const sameStop = (a, b) => a.kind === b.kind && a.step === b.step && a.case === b.case && a.at === b.at

export function createWorkflowLifecycle(rt, { store, now = Date.now, getContext, capture, assertWrite, assertEnabled, canRead, itemView, onChange }) {
  const drafts = new Map()
  const undos = new Map()
  const resuming = new WeakMap()
  let disposed = false

  function writable() {
    if (disposed) throw workflowError('read-only', 'The workflow library is closed.')
    assertWrite()
    assertEnabled()
  }

  function expire(map, ttl) {
    for (const [id, entry] of map) if (now() - entry.at > ttl) map.delete(id)
    while (map.size >= CACHE_LIMIT) map.delete(map.keys().next().value)
  }

  function rememberChange(previous, next, context) {
    expire(undos, UNDO_TTL)
    const undo = randomUUID()
    undos.set(undo, { id: next.id, previous: previous ? structuredClone(previous) : null, revision: next.revision, hash: digest(next), sessionId: context.sessionId, ownerKey: context.ownerKey, scopeKey: context.scopeKey, at: now() })
    onChange?.(next, context, undo)
    return undo
  }

  function noteRun(record) {
    if (isScriptWorkflow(record.workflow)) return
    const waiting = record.state?.waiting
    const failed = waiting?.type === 'failed' || record.status === 'needs_verification'
    const missing = waiting?.type === 'missing_case'
    const stepId = waiting?.step ?? record.error?.step
    const step = record.workflow?.steps.find(one => one.id === stepId)
    const chosen = record.state?.results?.[stepId]?.case
    const kind = failed && step ? 'fix' : missing && step?.kind === 'decide' && step.cases.includes(chosen) ? 'path' : undefined
    const current = kind ? { kind, step: stepId, ...(kind === 'path' ? { case: chosen } : {}) } : undefined
    const stops = record.learningStops ?? []
    if (resuming.has(record)) {
      if (resuming.get(record) === waiting) return
      resuming.delete(record)
    }
    const open = stops.findLast(stop => stop.endAt === undefined)
    if (open && (!current || open.kind !== current.kind || open.step !== current.step || open.case !== current.case)) open.endAt = now()
    if (current && (!open || open.endAt !== undefined)) {
      const seq = rt.ctx?.get?.('agents')?.get?.(record.sessionId)?.session?.seq
      stops.push({ ...current, ...(Number.isSafeInteger(record.turn) ? { turn: record.turn } : {}), ...(Number.isSafeInteger(seq) && seq >= 0 ? { fromSeq: seq } : {}), at: now() })
    }
    if (stops.length) record.learningStops = stops.slice(-24)
  }

  function beginContinuation(record, context) {
    const open = record.learningStops?.findLast(stop => stop.endAt === undefined)
    if (!open) return
    open.endAt = now()
    const seq = context.agent?.session?.seq
    if (Number.isSafeInteger(seq) && seq >= (open.fromSeq ?? 0)) open.toSeq = seq
    resuming.set(record, record.state?.waiting)
  }

  function learningView(record) {
    if (isScriptWorkflow(record.workflow)) return {}
    const item = store.read('items', record.workflowId)
    if (!item || item.status !== 'active' || item.revision !== record.revision || digest(item.workflow) !== record.sha256) return {}
    const stops = record.learningStops ?? []
    const view = {}
    for (const stop of stops) {
      if (stop.kind === 'fix') view.fix = { step: stop.step }
      if (stop.kind === 'path') view.path = { decide: stop.step, case: stop.case }
    }
    return view
  }

  function readItem(body, context) {
    const item = store.read('items', body.id)
    if (!canRead(item, context) || item.source.ownerKey !== context.ownerKey) throw unavailable()
    if (item.status !== 'active') throw workflowError('refused', 'Restore this workflow before learning a correction.')
    if ((body.revision ?? body.expectedRevision) !== item.revision) throw changed()
    if (item.shared && (context.private || item.source.private || (item.source.botId && rt.botOf?.(item.source.botId)?.private))) throw workflowError('refused', 'A private Bot workflow cannot be shared.')
    return item
  }

  function readEvidence(body, context, item, kind, expected) {
    const run = store.read('runs', body.runId)
    if (!run || run.sessionId !== context.sessionId || run.ownerKey !== context.ownerKey || run.scopeKey !== context.scopeKey || run.workflowId !== item.id || !context.captureSupported) throw unavailable()
    if (run.revision !== item.revision || run.sha256 !== digest(item.workflow) || digest(run.workflow) !== run.sha256) throw changed()
    const evidence = [...(run.learningStops ?? [])].reverse().find(stop => stop.kind === kind
      && (!body.step || stop.step === body.step) && (!body.decide || stop.step === body.decide)
      && (!body.case || stop.case === body.case) && (!expected || sameStop(stop, expected)))
    if (!evidence) throw workflowError('refused', `This run has no recorded ${kind === 'fix' ? 'failed step to fix' : 'missing case to learn'}.`)
    const step = run.workflow.steps.find(one => one.id === evidence.step)
    if (!step || (kind === 'path' && (step.kind !== 'decide' || !step.cases.includes(evidence.case)
      || run.workflow.steps.some(one => { const branch = caseOf(one); return branch?.decide === step.id && branch.case === evidence.case })))) throw workflowError('refused', 'This run does not have that missing case or failed step.')
    return { run, evidence }
  }

  async function recorded(body, context, item, kind, evidence, signal, turn) {
    let captured
    const fragment = Number.isSafeInteger(evidence.fromSeq)
    const bounds = fragment ? { fromSeq: evidence.fromSeq, ...(evidence.toSeq !== undefined ? { toSeq: evidence.toSeq } : {}) }
      : { startedAfter: evidence.at, ...(evidence.endAt !== undefined ? { finishedBefore: evidence.endAt } : {}) }
    try { captured = await capture(context, { turn, signal, ...bounds }) } catch (error) {
      if (error?.code?.startsWith?.('workflow/')) throw workflowError('refused', error.message)
      throw error
    }
    signal?.throwIfAborted()
    const fresh = await getContext(body.sessionId, signal)
    writable()
    if (fresh.sessionId !== context.sessionId || fresh.ownerKey !== context.ownerKey || fresh.scopeKey !== context.scopeKey || fresh.logicalAddress !== context.logicalAddress
      || captured.sessionId !== context.sessionId || captured.ownerKey !== context.ownerKey || captured.scopeKey !== context.scopeKey
      || (captured.logicalAddress !== undefined && captured.logicalAddress !== context.logicalAddress)) throw unavailable()
    const current = readItem(body, fresh)
    if (digest(current) !== digest(item)) throw changed()
    const checked = readEvidence(body, fresh, current, kind, evidence)
    const ranged = fragment && captured.fragment?.fromSeq === evidence.fromSeq && captured.fragment?.toSeq === checked.evidence.toSeq
    if (!Number.isSafeInteger(captured.turn) || !Number.isFinite(captured.startedAt) || !Number.isFinite(captured.finishedAt)
      || captured.finishedAt < captured.startedAt || (fragment ? !ranged : captured.startedAt <= evidence.at
        || (checked.evidence.endAt !== undefined && captured.finishedAt > checked.evidence.endAt)
        || (Number.isSafeInteger(checked.evidence.turn) && captured.turn <= checked.evidence.turn))) throw workflowError('refused', 'Choose a completed correction turn recorded after this run stopped and before it continued.')
    return { captured, context: fresh }
  }

  function checkBody(action, raw) {
    const body = workflowData(rt, raw, { maxBytes: 96_000, rejectSecrets: action !== 'undo' })
    if (!isRecord(body)) throw workflowError('invalid', 'Invalid workflow learning request.')
    const allowed = action === 'undo' ? ['sessionId', 'undo', 'token']
      : ['sessionId', 'id', 'revision', 'expectedRevision', 'runId', ...(action.endsWith('preview') ? ['turn', 'step', 'decide', 'case'] : ['draftId', 'choices'])]
    if (Object.keys(body).some(key => !allowed.includes(key))) throw workflowError('invalid', 'This request contains an unsupported field. Use recorded workflow actions.')
    if (typeof body.sessionId !== 'string' || !body.sessionId) throw workflowError('invalid', 'Select the workflow conversation.')
    if (action === 'undo') {
      body.undo = body.token ?? (isRecord(body.undo) ? body.undo.token : body.undo)
      if (typeof body.undo !== 'string' || !body.undo || body.undo.length > 64) throw workflowError('invalid', 'Choose a valid workflow undo token.')
    }
    return body
  }

  function checkChoices(choices, workflow) {
    if (choices === undefined) return
    const invalid = () => workflowError('invalid', 'Choose only recorded correction steps and inputs.')
    if (!isRecord(choices) || Object.keys(choices).some(key => !['skip', 'inputs'].includes(key))) throw invalid()
    if (choices.skip !== undefined && (!Array.isArray(choices.skip) || choices.skip.length > 40
      || choices.skip.some(id => typeof id !== 'string' || !workflow.steps.some(step => step.id === id)))) throw invalid()
    if (choices.inputs !== undefined) {
      if (!isRecord(choices.inputs)) throw invalid()
      for (const [name, input] of Object.entries(choices.inputs)) {
        if (!Object.hasOwn(workflow.args, name) || !isRecord(input) || Object.keys(input).some(key => !['name', 'value'].includes(key))
          || (input.name !== undefined && (typeof input.name !== 'string' || input.name.length > 120))) throw invalid()
      }
    }
  }

  async function endpoint(action, raw, signal) {
    if (!['fix-preview', 'keep-fix', 'path-preview', 'add-path', 'undo'].includes(action)) throw unavailable()
    writable()
    signal?.throwIfAborted()
    const body = checkBody(action, raw)
    const context = await getContext(body.sessionId, signal)
    writable()
    if (action === 'undo') {
      const kept = undos.get(body.undo)
      if (!kept || now() - kept.at > UNDO_TTL) { undos.delete(body.undo); throw workflowError('not-found', 'There is nothing to undo with that id.') }
      if (kept.sessionId !== context.sessionId || kept.ownerKey !== context.ownerKey || kept.scopeKey !== context.scopeKey) throw unavailable()
      const item = store.read('items', kept.id)
      if (!canRead(item, context) || item.source.ownerKey !== context.ownerKey) throw unavailable()
      if (item.revision !== kept.revision || digest(item) !== kept.hash) throw changed()
      const record = kept.previous ? { ...kept.previous, revision: item.revision + 1, updatedAt: now() } : { ...item, revision: item.revision + 1, status: 'deleted', updatedAt: now() }
      if (record.shared && (context.private || record.source.private || (record.source.botId && rt.botOf?.(record.source.botId)?.private))) throw workflowError('refused', 'A private Bot workflow cannot be shared.')
      store.write('items', record)
      undos.delete(body.undo)
      return itemView(record, context)
    }
    const kind = action === 'fix-preview' || action === 'keep-fix' ? 'fix' : 'path'
    const item = readItem(body, context)
    if (isScriptWorkflow(item.workflow)) throw workflowError('refused', 'Preview a new script revision to apply a correction.')
    if (action.endsWith('preview')) {
      const { evidence } = readEvidence(body, context, item, kind)
      const { captured, context: fresh } = await recorded(body, context, item, kind, evidence, signal, body.turn ?? 'latest')
      const view = draftCapturedWorkflow(rt, fresh, captured, { existingArgs: item.workflow.args, summary: item.workflow.summary })
      const workflow = parseWorkflow(rt, view.workflow)
      const draftId = randomUUID()
      expire(drafts, DRAFT_TTL)
      drafts.set(draftId, { itemId: item.id, revision: item.revision, hash: digest(item), runId: body.runId, kind, evidence: structuredClone(evidence), workflow, source: { sessionId: context.sessionId, ownerKey: context.ownerKey, scopeKey: context.scopeKey, turn: captured.turn, startedAt: captured.startedAt, finishedAt: captured.finishedAt }, capturedHash: digest(captured), at: now() })
      return { draftId, kind, workflow, draft: view.draft, source: sourceView(captured), runId: body.runId, lockedInputs: Object.keys(item.workflow.args), ...(kind === 'fix' ? { step: evidence.step } : { decide: evidence.step, case: evidence.case }) }
    }
    const draft = drafts.get(body.draftId)
    if (!draft || now() - draft.at > DRAFT_TTL || draft.kind !== kind || draft.itemId !== item.id || draft.runId !== body.runId
      || draft.source.sessionId !== context.sessionId || draft.source.ownerKey !== context.ownerKey || draft.source.scopeKey !== context.scopeKey) throw workflowError('refused', 'This correction preview expired or its source changed. Preview it again.')
    if (draft.revision !== item.revision || draft.hash !== digest(item)) throw changed()
    const { evidence } = readEvidence(body, context, item, kind, draft.evidence)
    const { captured, context: fresh } = await recorded(body, context, item, kind, evidence, signal, draft.source.turn)
    if (digest(captured) !== draft.capturedHash) throw changed()
    const choices = body.choices
    checkChoices(choices, draft.workflow)
    for (const name of Object.keys(item.workflow.args)) {
      const choice = choices?.inputs?.[name]
      if (choice && ((choice.name !== undefined && choice.name !== name) || (choice.value !== undefined && digest(choice.value) !== digest(item.workflow.args[name].default)))) throw workflowError('invalid', 'Keep existing workflow inputs unchanged while learning a correction.')
    }
    const selected = applyChoices(draft.workflow, choices)
    if (selected.error) throw workflowError('invalid', selected.error)
    const base = { ...item.workflow, args: { ...item.workflow.args, ...selected.args } }
    const merged = kind === 'fix' ? insertFix(base, evidence.step, selected.steps)
      : applyEdit(base, { action: 'add_case', decide: { id: evidence.step }, case: evidence.case, steps: selected.steps })
    if (merged.error) throw workflowError('invalid', merged.error)
    const workflow = parseWorkflow(rt, merged)
    const learnedFrom = { kind, runId: body.runId, step: evidence.step, ...(evidence.case ? { case: evidence.case } : {}), source: sourceView(captured), at: now() }
    const next = { ...item, workflow, revision: item.revision + 1, updatedAt: now(), learningHistory: [...(item.learningHistory ?? []), learnedFrom].slice(-24) }
    store.write('items', next)
    const undo = rememberChange(item, next, fresh)
    drafts.delete(body.draftId)
    return { ...itemView(next, fresh), learnedFrom, undo: { token: undo, expiresAt: now() + UNDO_TTL } }
  }

  function dispose() {
    disposed = true
    drafts.clear()
    undos.clear()
  }

  return { endpoint, rememberChange, noteRun, learningView, dispose, beginContinuation }
}
