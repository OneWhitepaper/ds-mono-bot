import { redactSecretsForLog } from '../../../ds-bot/src/shared/secret-mask.js'

const PRIVATE_FIELD = /(?:api.?key|authorization|cookie|password|secret|credential|token)/i
const NUMERIC_STATS = new Set(['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'firstTokenTime'])
const BINARY_FIELD = /(?:base64|imageData|audioData|rawBody)/i
const ASSIGNMENT = /((?:api[-_ ]?key|authorization|set[-_ ]?cookie|cookie|password|secret|credential|(?:access|refresh|auth|session|id)[-_ ]?token|token)(?:\\?["'])?\s*[:=]\s*)(?:(?:Bearer|Basic)\s+)?(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;\n]+)/gi
const safeText = value => redactSecretsForLog(value).replace(ASSIGNMENT, '$1[redacted]')

// The view never offers a reveal/export of raw request material. Its independent
// budget bounds even deeply nested payloads and large recorded model streams.
export function safeValue(value, budget = { chars: 16000, nodes: 500 }, depth = 0, seen = new Set()) {
  if (--budget.nodes < 0 || depth > 7) { budget.omitted = true; return '…' }
  if (typeof value === 'string') {
    if (/^(?:data:|blob:)/i.test(value)) return '[binary content]'
    if (budget.chars <= 0) { budget.omitted = true; return '…' }
    const text = safeText(value)
    const kept = text.slice(0, budget.chars)
    budget.chars -= kept.length
    if (kept.length < text.length) { budget.omitted = true; return `${kept}…` }
    return kept
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value
  if (!value || typeof value !== 'object') return null
  if (seen.has(value)) return '…'
  seen.add(value)
  if ((Array.isArray(value) ? value.length : Object.keys(value).length) > 80) budget.omitted = true
  const result = Array.isArray(value)
    ? value.slice(0, 80).map(item => safeValue(item, budget, depth + 1, seen))
    : Object.fromEntries(Object.entries(value).slice(0, 80).map(([key, item]) => [safeValue(key.slice(0, 160), budget, depth + 1, seen),
      NUMERIC_STATS.has(key) && (item === null || Number.isFinite(item)) ? item
        : PRIVATE_FIELD.test(key) ? '[redacted]' : BINARY_FIELD.test(key) ? '[binary content]' : safeValue(item, budget, depth + 1, seen)]))
  seen.delete(value)
  return result
}

function categoryOf(event) {
  const type = event.type ?? ''
  if (type === 'llm/retry' || type === 'llm/retry-started' || type === 'turn/end' && event.data?.reason?.kind === 'error') return 'errors'
  if (type === 'system/message' || type === 'request/context') return 'context'
  if (type === 'user/message' && event.data?.source?.kind !== 'user') return 'context'
  if (type.startsWith('tool/') || type === 'developer/message') return 'tools'
  if (type.startsWith('request/') || type.startsWith('assistant/') || type === 'step/start' || type === 'step/end' || type === 'model/selection') return 'inference'
  return 'other'
}

export function buildSessionTrace(log) {
  return (Array.isArray(log?.events) ? log.events : []).map((event, index) => {
    const data = safeValue(event?.data ?? {})
    const message = event?.type === 'system/message' ? data.message : data
    const context = (event?.type === 'system/message' || event?.type === 'user/message' && message?.source?.kind !== 'user')
      ? { source: message?.source, content: message?.content }
      : null
    return {
      id: Number.isSafeInteger(event?.seq) ? `seq:${event.seq}` : `event:${index}`,
      seq: Number.isSafeInteger(event?.seq) ? event.seq : null,
      time: Number.isFinite(event?.time) ? event.time : null,
      type: safeText(String(event?.type ?? 'unknown')).slice(0, 256),
      turn: Number.isSafeInteger(event?.data?.turn) ? event.data.turn : null,
      step: Number.isSafeInteger(event?.data?.step) ? event.data.step : null,
      category: categoryOf(event ?? {}),
      context,
      data,
    }
  })
}

export function traceFocusSeq(entries, target) {
  if (Number.isSafeInteger(target?.seq) && entries.some(entry => entry.seq === target.seq)) return target.seq
  if (!Number.isSafeInteger(target?.turn)) return null
  const turn = entries.filter(entry => entry.turn === target.turn)
  return (turn.findLast(entry => entry.category === 'errors') ?? turn.at(-1))?.seq ?? null
}
