const knownTurn = value => Number.isSafeInteger(value) && value >= 0
const hasItems = value => Array.isArray(value) && value.length > 0
const isForkClosure = fact => fact?.reason?.kind === 'forked'
const ACTION_TOOLS = new Set([
  'present', 'ask_user', 'ask_user_question', 'request_user_input', 'exit_plan_mode',
  'show_view', 'request_secret', 'request_connector', 'mail_send', 'propose_action',
  'browser_handoff', 'computer_handoff', 'cua',
])

const toolName = block => block?.name || block?.call?.name || ''

function toolNeedsMainTranscript(row) {
  const blocks = [row.block]
  while (blocks.length) {
    const block = blocks.pop()
    const name = toolName(block) || row.toolName || ''
    if (ACTION_TOOLS.has(name) || name.startsWith('cua_driver_native__')
      || block?.error?.code === 'AUTO_REVIEW_DENIED') return true
    if (hasItems(block?.subCalls)) blocks.push(...block.subCalls)
  }
  return false
}

function endStatus(reason) {
  switch (reason?.kind) {
    case 'completed':
    case 'done': return 'completed'
    case 'aborted':
    case 'interrupted': return 'stopped'
    case 'error': return 'failed'
    default: return 'closed'
  }
}

function turnFacts(events, rows) {
  const turns = new Map()
  const get = turn => {
    let fact = turns.get(turn)
    if (!fact) {
      fact = { hasStart: false, hasEnd: false }
      turns.set(turn, fact)
    }
    return fact
  }
  let currentTurn
  let order = 0
  for (const entry of Array.isArray(events) ? events : []) {
    const event = entry?.event ?? entry
    if (event?.type !== 'turn/start' && event?.type !== 'turn/end') continue
    const turn = knownTurn(event.data?.turn) ? event.data.turn : currentTurn
    if (!knownTurn(turn)) continue
    const fact = get(turn)
    if (event.type === 'turn/start') {
      currentTurn = turn
      if (!fact.hasStart) {
        fact.hasStart = true
        fact.startSeq = event.seq
        if (Number.isFinite(event.time)) fact.startTime = event.time
      }
      fact.order = ++order
    } else {
      fact.hasEnd = true
      fact.reason = event.data?.reason
      if (Number.isFinite(event.time)) fact.endTime = event.time
      if (currentTurn === turn) currentTurn = undefined
    }
  }
  for (const row of rows) {
    if (row?.kind !== 'turn-tail' || !knownTurn(row.turn)) continue
    const info = row.turnInfo
    if (!info?.end) continue
    const fact = get(row.turn)
    if (!fact.hasEnd) {
      fact.hasEnd = true
      fact.reason = info.end.data?.reason
      if (Number.isFinite(info.end.time)) fact.endTime = info.end.time
    }
    // Pagination substitutes the end mark for a missing start. The process data
    // exists only when projection actually saw turn/start, so that fallback is not timing evidence.
    const realStart = typeof info.data?.has === 'function' && info.data.has('turn-process')
    if (!fact.hasStart && realStart) {
      fact.hasStart = true
      fact.startSeq = info.start?.seq
      if (Number.isFinite(info.start?.time)) fact.startTime = info.start.time
    }
  }
  return turns
}

const systemPromptRow = (row, rawSystemSeqs) => row?.kind === 'context'
  && (row.source?.kind === 'system-prompt' || rawSystemSeqs?.has(row.seq))
const contentIndex = value => Number.isSafeInteger(value) && value >= 0

function validSystemSections(source) {
  return Array.isArray(source.sections)
    && (source.reset === undefined || typeof source.reset === 'boolean')
    && source.sections.every(section => section && typeof section.name === 'string' && section.name.trim() !== ''
      && (section.noticeIndex === undefined || (Array.isArray(section.noticeIndex) && section.noticeIndex.every(contentIndex)))
      && (section.state === 'retired' || (section.state === 'active' && Number.isFinite(section.order) && contentIndex(section.contentIndex))))
}

// Only public append updates with a known surviving prompt baseline belong in
// Chat. Replacements inherit surface positions, including chained replacements;
// an unloaded endpoint leaves later prompt classification unknown until replay.
function visibleSystemUpdates(events) {
  const visible = new Set()
  const rawSystemSeqs = new Set()
  let nodes = []
  let replacements = new Map()
  let firstSeq
  let uncertain = false
  for (const entry of Array.isArray(events) ? events : []) {
    const event = entry?.event ?? entry
    const system = event?.type === 'system/message'
    if (system && contentIndex(event.seq)) rawSystemSeqs.add(event.seq)
    const op = event?.surfaceOp
    const replace = op && typeof op === 'object' && op.op === 'replace'
    if ((!system && !replace) || !contentIndex(event?.seq)) continue
    firstSeq ??= event.seq
    if (uncertain) continue
    let position = event.seq
    if (replace) {
      if (!contentIndex(op.startSeq) || !contentIndex(op.endSeq)
        || [op.startSeq, op.endSeq].some(seq => seq < firstSeq && !replacements.has(seq))) {
        uncertain = true
        continue
      }
      position = replacements.get(op.startSeq) ?? op.startSeq
      const end = replacements.get(op.endSeq) ?? op.endSeq
      if (position > end) { uncertain = true; continue }
      nodes = nodes.filter(node => node.position < position || node.position > end)
      replacements = new Map([...replacements].filter(([, at]) => at < position || at > end))
      replacements.set(event.seq, position)
    }
    if (!system || (op !== 'append' && !replace)) continue
    const message = event.data?.message
    const source = message?.source
    if (source?.kind !== 'system-prompt') continue
    if (op === 'append' && nodes.some(node => node.nonEmpty) && validSystemSections(source)) visible.add(event.seq)
    const nonEmpty = Array.isArray(message.content) && message.content.some(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '')
    nodes.push({ position, nonEmpty })
  }
  return { visible, rawSystemSeqs }
}

function processEvidence(row) {
  return row?.kind === 'tool' || row?.kind === 'model-retry' || (row?.kind === 'assistant'
    && (hasItems(row.texts) || hasItems(row.images) || hasItems(row.activity)
      || (typeof row.reasoning === 'string' && row.reasoning.trim() !== '')))
}

function orderedAgentRows(rows, facts, { visible: systemUpdates, rawSystemSeqs }) {
  const turnsWithActivity = new Set(rows.filter(row => knownTurn(row?.turn)
    && (row.kind === 'user' || row.kind === 'answer' || processEvidence(row))).map(row => row.turn))
  const ordered = []
  const started = new Set()
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    if (systemPromptRow(row, rawSystemSeqs)) {
      const fact = facts.get(row.turn)
      // An edit can inherit the prompt preparation of a turn that never ran in this version.
      if (!systemUpdates.has(row.seq) || (isForkClosure(fact) && fact.hasStart && !turnsWithActivity.has(row.turn))) continue
    }
    if (row.kind === 'user' && knownTurn(row.turn) && facts.get(row.turn)?.hasStart && !started.has(row.turn)) {
      let at = ordered.length
      while (at > 0 && ordered[at - 1].kind === 'context' && !systemPromptRow(ordered[at - 1], rawSystemSeqs) && ordered[at - 1].turn === row.turn) at -= 1
      const context = ordered.splice(at)
      ordered.push(row, ...context)
    } else ordered.push(row)
    if (knownTurn(row.turn) && (processEvidence(row) || row.kind === 'answer')) started.add(row.turn)
  }
  return ordered
}

function rowItems(row, customAssistant) {
  if (row.kind !== 'assistant' || customAssistant) {
    const process = row.kind === 'context' || (row.kind === 'tool' && !toolNeedsMainTranscript(row))
    return [{ key: row.key, row, mode: 'full', process }]
  }
  const items = []
  if ((typeof row.reasoning === 'string' && row.reasoning.trim() !== '') || hasItems(row.activity)) {
    items.push({ key: `${row.key}:reasoning`, row, mode: 'reasoning', process: true })
  }
  if (hasItems(row.texts) || hasItems(row.images)) {
    items.push({ key: `${row.key}:reply`, row, mode: 'reply', process: false })
  }
  return items.length > 0 ? items : [{ key: row.key, row, mode: 'full', process: false }]
}

function markProgressReplies(items) {
  // A tool in the same model step identifies commentary. Boundaries and partial
  // history can remove that evidence, so keep ambiguous replies in the transcript.
  const toolSteps = new Set()
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    const { row } = item
    if (item.process) {
      if (row.kind === 'tool' && knownTurn(row.step)) toolSteps.add(row.step)
    } else if (item.mode === 'reply' && knownTurn(row.step) && toolSteps.has(row.step)
      && !row.isClosingReply && !hasItems(row.images)) {
      item.process = true
    } else {
      toolSteps.clear()
    }
  }
}

/**
 * Describes Agent presentation without changing the shared Bot/Agent transcript.
 * Turn items stay in timeline order under one stable parent: folding can hide
 * process wrappers without moving live tools or duplicating assistant replies.
 */
export function buildAgentTurnSections({ committed = [], live = [], events = [], sessionId = '', running = false, customAssistant = false } = {}) {
  const rows = [...(Array.isArray(committed) ? committed : []), ...(Array.isArray(live) ? live : [])]
  const facts = turnFacts(events, rows)
  const systemUpdates = visibleSystemUpdates(events)
  const ordered = orderedAgentRows(rows, facts, systemUpdates)
  let activeTurn
  let activeOrder = -1
  for (const [turn, fact] of facts) {
    if (!fact.hasEnd && fact.hasStart && (fact.order ?? 0) > activeOrder) {
      activeTurn = turn
      activeOrder = fact.order ?? 0
    }
  }
  // A follow snapshot can omit turn/start while still carrying an exact live turn.
  for (const row of Array.isArray(live) ? live : []) {
    if (knownTurn(row?.turn) && !facts.get(row.turn)?.hasEnd) activeTurn = row.turn
  }

  const sections = []
  const byTurn = new Map()
  const interleaved = new Set()
  const hasActivity = new Set()
  let current
  let boundaryKey = 'start'
  for (const row of ordered) {
    if (!row || typeof row !== 'object') continue
    const turn = row.turn
    const systemPrompt = systemPromptRow(row, systemUpdates.rawSystemSeqs)
    // Preserve turn-tail extensions without giving a synthetic closure an empty process wrapper.
    const detachedForkTail = row.kind === 'turn-tail' && current?.turn !== turn && isForkClosure(facts.get(turn))
    if (!knownTurn(turn) || row.kind === 'user' || row.kind === 'answer' || systemPrompt || detachedForkTail) {
      if (!systemPrompt && knownTurn(turn) && hasActivity.has(turn)) interleaved.add(turn)
      for (const item of rowItems(row, customAssistant)) sections.push({ kind: 'row', ...item, process: false })
      current = undefined
      boundaryKey = row.key
      continue
    }
    if (current?.turn !== turn) {
      if (current) boundaryKey = current.items.at(-1)?.key ?? current.key
      const previous = byTurn.get(turn) ?? []
      const segment = previous.length === 0 ? 'start' : `after:${boundaryKey}`
      current = { kind: 'turn', key: JSON.stringify(['agent-turn', sessionId, turn, segment]), turn, items: [] }
      sections.push(current)
      previous.push(current)
      byTurn.set(turn, previous)
    }
    const items = rowItems(row, customAssistant)
    current.items.push(...items)
    if (processEvidence(row)) hasActivity.add(turn)
  }
  for (const [turn, segments] of byTurn) {
    const fact = facts.get(turn)
    const status = fact?.hasEnd ? endStatus(fact.reason) : running && activeTurn === turn ? 'running' : 'unknown'
    const durationMs = fact?.hasStart && fact.hasEnd && Number.isFinite(fact.startTime) && Number.isFinite(fact.endTime) && fact.endTime >= fact.startTime
      ? fact.endTime - fact.startTime
      : undefined
    for (const [index, section] of segments.entries()) {
      markProgressReplies(section.items)
      section.status = status
      section.showHeader = index === 0 && !isForkClosure(fact)
      section.hasStart = fact?.hasStart === true
      section.hasEnd = fact?.hasEnd === true
      section.startTime = fact?.startTime
      section.endTime = fact?.endTime
      section.durationMs = durationMs
      section.hasProcess = section.items.some(item => item.process)
      section.firstProcessKey = section.items.find(item => item.process)?.key
      section.alwaysOpen = status !== 'completed' || !section.hasStart || segments.length > 1 || interleaved.has(turn)
    }
  }
  return sections
}
