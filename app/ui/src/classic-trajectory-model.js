import { assistantStreamFirstTokenTime } from '@deepseek-ai/dsh-llm/assistant-stream'
import { safeValue } from './session-trace-model.js'

const index = value => Number.isSafeInteger(value) ? value : null
const time = value => Number.isFinite(value) ? value : null
const text = value => typeof value === 'string' ? value : ''
const stepKey = ({ turn, step }) => turn === null || step === null ? null : `${turn}:${step}`
const REQUEST_OUTCOMES = new Set(['assistant/message', 'assistant/attempt', 'llm/retry', 'llm/retry-started', 'tool/call', 'tool/result', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch'])

function parseArguments(value) {
  if (typeof value !== 'string') return value
  if (!value.trim()) return undefined
  try {
    return JSON.parse(value)
  } catch {
    return '[invalid JSON]'
  }
}

function prepareContentBlock(block) {
  return block?.type === 'tool-call'
    ? { type: block.type, name: block.name, arguments: parseArguments(block.arguments) }
    : block
}

export function safeTrajectoryBlock(block, budget) {
  return safeValue(prepareContentBlock(block), budget)
}

function contentDetail(blocks) {
  // One extra block lets the bounded renderer report omitted content.
  return Array.isArray(blocks) ? blocks.slice(0, 81).map(prepareContentBlock) : undefined
}

function messageDetail(event, message, fields = {}) {
  // Replay state is provider-owned. The assembled blocks are the readable record.
  const { replayState: _replayState, ...source } = message?.source ?? {}
  return {
    ...(message?.source ? { source } : {}),
    content: contentDetail(message?.content),
    ...(event.surfaceOp?.op === 'replace' ? { surfaceOp: event.surfaceOp } : {}),
    ...(event.sourceEventSeqs ? { sourceEventSeqs: event.sourceEventSeqs } : {}),
    ...fields,
  }
}

function finishRecord(stream) {
  // Credentials can cross delta boundaries. Retain timing, never raw fragments.
  const records = Array.isArray(stream) ? stream : []
  const record = records.findLast(item => item?.type === 'chunk' && item.chunk?.type === 'finish')
  let firstTokenTime
  try {
    firstTokenTime = time(assistantStreamFirstTokenTime(records))
  } catch {
    firstTokenTime = null
  }
  return { reason: record?.chunk?.reason, end: time(record?.time), firstTokenTime }
}

function routeOf(value) {
  const provider = text(value?.provider)
  const model = text(value?.model)
  return provider || model ? { provider, model } : undefined
}

function changeRoute(previous, next) {
  if (!next) return previous
  return previous?.provider === next.provider && previous?.model === next.model ? { ...previous, ...next } : next
}

function contentPreview(blocks) {
  if (!Array.isArray(blocks)) return ''
  const ofType = type => blocks.filter(block => block?.type === type).map(block => text(block.text)).join(' ').trim()
  return ofType('text') || ofType('reasoning') || blocks.map(block => {
    if (block?.type === 'tool-addition' || block?.type === 'tool-removal') return text(block.toolName)
    return text(block?.attachment?.name) || text(block?.name) || text(block?.type)
  }).filter(Boolean).join(', ')
}

function failurePreview(failure) {
  return text(failure?.message) || text(failure?.reason) || text(failure?.code) || text(failure)
}

function describe({ name: rawName, detail: rawDetail, ...row }) {
  const budget = { chars: 128 * 1024, nodes: 3000 }
  const detail = rawDetail && safeValue(rawDetail, budget)
  const name = rawName && text(safeValue(rawName)).slice(0, 200)
  const route = detail?.route ?? detail?.header?.config
  const full = (detail?.source?.form === 'notice' ? text(detail.source.summary) : '')
    || contentPreview(detail?.result?.content ?? detail?.content ?? detail?.summary)
    || failurePreview(detail?.result?.error ?? detail?.failure ?? detail?.finish?.failure ?? detail?.reason?.error ?? detail?.reason?.reason ?? detail?.error)
    || text(detail?.source?.summary)
    || [text(route?.provider), text(route?.model)].filter(Boolean).join(' / ')
    || (detail?.arguments !== undefined ? JSON.stringify(detail.arguments) : '')
  const line = full.replace(/\s+/g, ' ').trim()
  const preview = line.length > 240 ? `${line.slice(0, 239)}…` : line
  return {
    ...row, preview,
    ...(name ? { name } : {}),
    ...(detail ? { detail } : {}),
    ...(budget.omitted ? { detailOmitted: true } : {}),
    searchText: [row.role, row.label, row.status, name, preview, JSON.stringify(detail)].filter(Boolean).join(' ').toLowerCase(),
  }
}

function turnStatus(reason) {
  switch (reason?.kind) {
    case 'completed': return 'done'
    case 'aborted':
    case 'interrupted':
    case 'forked':
    case 'max-tokens': return 'stopped'
    default: return 'error'
  }
}

function recordRowId(kind, identity, seq) {
  if (!identity) return `seq:${seq}`
  // Keep the row key stable when a start is paged in, without displaying an opaque provider ID.
  let hash = 0xcbf29ce484222325n
  for (let i = 0; i < identity.length; i++) hash = BigInt.asUintN(64, (hash ^ BigInt(identity.charCodeAt(i))) * 0x100000001b3n)
  return `${kind}:${hash.toString(36)}`
}

const compatibleScope = (left, right) => (left.turn === null || right.turn === null || left.turn === right.turn)
  && (left.step === null || right.step === null || left.step === right.step)

export function buildTrajectoryRows(events) {
  const journal = (Array.isArray(events) ? events : [])
    .filter(event => index(event?.seq) !== null && typeof event.type === 'string')
    .sort((a, b) => a.seq - b.seq)
  const rows = []
  const models = new Map()
  const tools = new Map()
  const toolDetails = new Map()
  const usedToolIds = new Set()
  const compactions = new Map()
  const closedTurns = new Map()
  let openTurn = null
  let openStep = null
  let pendingModel
  let seenSystem = false
  let route

  function makeRow(event, scope, role, lane, label, fields = {}) {
    const at = time(event.time)
    return { id: `seq:${event.seq}`, seq: event.seq, seqs: [event.seq], ...scope, role, lane, label, start: at, end: at, ...fields }
  }

  function add(...args) {
    const row = makeRow(...args)
    rows.push(row)
    return row
  }

  function showModel(model) {
    if (!model || model !== pendingModel) return
    // step/start precedes admitted inputs; it is the timing anchor, not the ledger position.
    rows.push(model.row)
    pendingModel = undefined
  }

  function tool(event, scope) {
    const { type } = event
    const data = event.data ?? {}
    const nested = type === 'tool/ptc-dispatch-start' || type === 'tool/ptc-dispatch'
    const starting = type === 'tool/call' || type === 'tool/ptc-dispatch-start'
    const callId = text(nested ? data.subCallId : starting ? data.callId : data.message?.source?.callId ?? data.message?.toolCallId ?? data.callId)
    const calls = tools.get(callId) ?? []
    let row = starting ? undefined : calls.findLast(call => call.status === 'running'
      && toolDetails.get(call).nested === nested && compatibleScope(call, scope))
    if (!row) {
      const identity = callId && JSON.stringify(nested ? ['nested', callId] : ['native', callId, scope.turn, scope.step])
      const baseId = recordRowId('tool', identity, event.seq)
      const id = usedToolIds.has(baseId) ? `${baseId}:${event.seq}` : baseId
      usedToolIds.add(id)
      row = add(event, scope, 'tool', 'tool', starting ? 'Tool call' : 'Tool result', {
        id, start: starting ? time(event.time) : null, end: null, status: 'running', detail: {},
      })
      if (callId) {
        calls.push(row)
        tools.set(callId, calls)
      }
      toolDetails.set(row, { nested, starting })
    } else {
      row.seqs.push(event.seq)
      row.turn ??= scope.turn
      row.step ??= scope.step
    }
    const info = toolDetails.get(row)
    if (nested && data.parentCallId) info.parentCallId = data.parentCallId
    if (data.name) row.name = data.name
    if (data.arguments !== undefined) row.detail.arguments = nested ? data.arguments : parseArguments(data.arguments)
    if (starting) return

    info.resultSeq = event.seq
    const result = nested ? data : data.message
    const error = result?.error ?? data.error
    row.detail.result = { content: contentDetail(result?.content), ...(error ? { error } : {}), ...(data.meta !== undefined ? { meta: data.meta } : {}) }
    row.end = time(event.time)
    row.status = result?.isError ? 'error' : 'done'
  }

  function compaction(event, scope) {
    const data = event.data ?? {}
    const identity = text(data.compactionId)
    const summaryEvent = event.type === 'compaction/summary'
    const { rawOutput: _rawOutput, summary, ...facts } = data
    if (!identity && summaryEvent) {
      add(event, scope, 'context', 'input', 'Context summary', { detail: { summary: contentDetail(summary), ...facts } })
      return
    }
    let row = identity ? compactions.get(identity) : undefined
    if (!row) {
      row = add(event, { turn: scope.turn, step: null }, 'model', 'model', 'Context summary', {
        id: recordRowId('compaction', identity, event.seq), start: null, end: null,
        detail: { purpose: 'compaction', timing: { startedAt: null, summaryAt: null, completedAt: null } },
      })
      if (identity) compactions.set(identity, row)
    } else row.seqs.push(event.seq)
    Object.assign(row.detail, facts)
    if (data.turn === null || index(data.turn) !== null) row.turn = data.turn
    if (event.type === 'compaction/start') {
      row.start = time(event.time)
      row.detail.timing.startedAt = row.start
      row.status = 'running'
    } else if (summaryEvent) {
      row.detail.summary = contentDetail(summary)
      row.detail.timing.summaryAt = time(event.time)
    } else {
      row.end = time(event.time)
      row.detail.timing.completedAt = row.end
      row.status = data.error === undefined ? 'done' : 'error'
    }
  }

  let previousSeq = null
  for (const event of journal) {
    if (event.seq === previousSeq) continue
    previousSeq = event.seq
    const data = event.data ?? {}
    const turn = data.turn === null ? null : index(data.turn) ?? openTurn
    const step = data.step === null ? null : index(data.step) ?? (turn === openTurn ? openStep : null)
    const scope = { turn, step }
    const model = models.get(stepKey(scope))
    if (REQUEST_OUTCOMES.has(event.type)) showModel(model)
    switch (event.type) {
      case 'turn/start':
        showModel(pendingModel)
        openTurn = index(data.turn)
        openStep = null
        break
      case 'turn/end': {
        if (turn === openTurn) showModel(pendingModel)
        const status = turnStatus(data.reason)
        if (turn !== null) closedTurns.set(turn, status)
        if (status !== 'done') add(event, { turn, step: null }, 'error', step === null ? 'input' : 'model', status === 'stopped' ? 'Turn stopped' : 'Turn failed', {
          start: null, status, detail: { reason: data.reason },
        })
        if (turn === openTurn) {
          openTurn = null
          openStep = null
        }
        break
      }
      case 'step/start': {
        showModel(pendingModel)
        openTurn = turn
        openStep = index(data.step)
        const requestScope = { turn, step: openStep }
        const row = makeRow(event, requestScope, 'model', 'model', 'Model request', {
          ...(turn !== null && openStep !== null ? { request: requestScope } : {}),
          end: null, status: 'running', detail: route ? { route } : {},
        })
        pendingModel = { row }
        const key = stepKey(requestScope)
        if (key !== null) models.set(key, pendingModel)
        break
      }
      case 'step/end':
        showModel(model)
        if (model) {
          model.row.seqs.push(event.seq)
          model.stepEnded = true
        }
        if (turn === openTurn && step === openStep) openStep = null
        break
      case 'request/header': {
        route = changeRoute(route, routeOf(data.header?.config))
        if (model) {
          model.row.seqs.push(event.seq)
          model.row.detail.route = route
          const headers = model.row.detail.headers ??= []
          headers.push({ ...data, seq: event.seq })
        } else {
          add(event, scope, 'model', 'model', 'Request header', { start: null, detail: data })
        }
        break
      }
      case 'request/context':
        if (routeOf(data)) route = data
        if (model) {
          model.row.seqs.push(event.seq)
          model.row.detail.route = route
        }
        break
      case 'system/message': {
        const replaced = event.surfaceOp?.op === 'replace'
        const label = seenSystem || replaced ? 'System prompt update' : journal[0].seq === 0 ? 'Initial system prompt' : 'System prompt'
        add(event, scope, 'system', 'input', label, { detail: messageDetail(event, data.message) })
        seenSystem = true
        break
      }
      case 'user/message': {
        const human = data.source?.kind === 'user'
        add(event, scope, human ? 'user' : 'context', 'input', human ? 'User message' : event.surfaceOp?.op === 'replace' ? 'Context replacement' : 'Context message', {
          detail: messageDetail(event, data),
        })
        break
      }
      case 'developer/message': {
        const blocks = data.message?.content
        const changesTools = Array.isArray(blocks) && blocks.length > 0
          && blocks.every(block => block?.type === 'tool-addition' || block?.type === 'tool-removal')
        add(event, scope, 'context', 'input', changesTools ? 'Tools updated' : 'Developer update', { detail: messageDetail(event, data.message, { headerSeq: data.headerSeq }) })
        break
      }
      case 'compaction/start':
      case 'compaction/summary':
      case 'compaction/end': {
        compaction(event, scope)
        break
      }
      case 'assistant/message': {
        const finish = finishRecord(data.stream)
        const status = data.interrupted || finish.reason?.kind === 'aborted' ? 'stopped' : finish.reason?.kind === 'error' ? 'error' : 'done'
        const end = time(event.time) ?? finish.end
        if (model) model.firstTokenTime ??= finish.firstTokenTime
        const timing = { stepStartTime: model?.row.start ?? null, firstTokenTime: model?.firstTokenTime ?? finish.firstTokenTime, completedTime: end }
        const accounting = { timing, ...(data.usage !== undefined ? { usage: data.usage } : {}) }
        add(event, scope, 'assistant', 'model', 'Assistant output', { start: null, end, status, detail: messageDetail(event, data.message, { finish: finish.reason, ...accounting }) })
        if (model) {
          model.settled = true
          model.row.end = end
          model.row.status = status
          model.row.detail.route = changeRoute(model.row.detail.route, routeOf(data.message?.source))
          Object.assign(model.row.detail, accounting)
        }
        break
      }
      case 'assistant/attempt': {
        const finish = finishRecord(data.stream)
        const status = finish.reason?.kind === 'aborted' ? 'stopped' : 'error'
        const end = time(event.time) ?? finish.end
        if (model) model.firstTokenTime ??= finish.firstTokenTime
        const timing = { stepStartTime: model?.row.start ?? null, firstTokenTime: model?.firstTokenTime ?? finish.firstTokenTime, completedTime: end }
        add(event, scope, 'error', 'model', 'Model attempt', { start: null, end, status, detail: { finish: finish.reason, timing } })
        if (model) {
          model.attempt = { status, end }
          model.row.detail.timing = { ...timing, completedTime: null }
        }
        break
      }
      case 'llm/retry':
        add(event, scope, 'error', 'model', 'Model retry scheduled', { status: 'error', detail: data })
        break
      case 'llm/retry-started':
        add(event, scope, 'model', 'model', 'Model retry started', { detail: data })
        if (model) model.attempt = null
        break
      case 'tool/call':
      case 'tool/result':
      case 'tool/ptc-dispatch-start':
      case 'tool/ptc-dispatch':
        tool(event, scope)
        break
      default:
        break
    }
  }
  showModel(pendingModel)
  for (const model of models.values()) {
    const closed = closedTurns.get(model.row.turn)
    if (model.settled || !(model.stepEnded || closed)) continue
    model.row.status = closed && closed !== 'done' ? closed : model.attempt?.status ?? 'done'
    model.row.end = model.attempt?.end ?? null
  }
  // A clipped page may only contain the parent's result, after its children.
  function parentOf(row) {
    const { parentCallId, resultSeq } = toolDetails.get(row)
    if (!parentCallId) return undefined
    return tools.get(parentCallId)?.findLast(candidate => {
      const parent = toolDetails.get(candidate)
      return candidate !== row && compatibleScope(row, candidate)
        && (!parent.starting || candidate.seq < row.seq)
        && (parent.resultSeq === undefined || parent.resultSeq > (resultSeq ?? row.seq))
    })
  }
  for (const row of toolDetails.keys()) {
    const parent = parentOf(row)
    if (parent) {
      row.parentId = parent.id
      const seen = new Set([row])
      for (let ancestor = parent; ancestor && !seen.has(ancestor) && (row.turn === null || row.step === null); ancestor = parentOf(ancestor)) {
        seen.add(ancestor)
        row.turn ??= ancestor.turn
        row.step ??= ancestor.step
      }
    }
    const closed = closedTurns.get(row.turn)
    if (row.status === 'running' && closed) row.status = closed === 'done' ? 'stopped' : closed
  }
  return rows.map(describe)
}
