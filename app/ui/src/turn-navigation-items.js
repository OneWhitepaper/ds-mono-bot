import { redactSecretsForLog } from '../../../ds-bot/src/shared/secret-mask.js'

const EMPTY_ITEMS = Object.freeze([])
const turnNumber = value => Number.isSafeInteger(value) && value >= 0
const eventSeq = value => turnNumber(value) && !Object.is(value, -0)

function preview(value, limit) {
  const text = redactSecretsForLog(value).replace(/\s+/g, ' ').trim()
  if (text.length <= limit) return text
  return `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}…`
}

// Adapted from DeepSeek Harness's mergeTurnRailItems (see NOTICE).
export function mergeTurnRailItems(outline, loadedTurns, canPage) {
  const byTurn = new Map()
  for (const entry of Array.isArray(outline) ? outline : EMPTY_ITEMS) {
    if (!turnNumber(entry?.turn) || !eventSeq(entry.seq)) continue
    byTurn.set(entry.turn, {
      turn: entry.turn,
      seq: entry.seq,
      prompt: preview(entry.prompt, 50),
      response: preview(entry.response, 120),
      anchor: { kind: 'unloaded' },
    })
  }
  const knownTurns = new Set()
  for (const item of loadedTurns) {
    if (!turnNumber(item?.turn)) continue
    const previous = byTurn.get(item.turn)
    const row = previous?.anchor.row ?? item.row
    knownTurns.add(item.turn)
    byTurn.set(item.turn, {
      turn: item.turn,
      seq: eventSeq(item.seq) ? item.seq : previous?.seq,
      prompt: previous?.prompt ?? '',
      response: previous?.response ?? '',
      anchor: row == null ? { kind: 'unloaded' } : { kind: 'loaded', row },
    })
  }
  // A fetched turn without a mounted row can still be reached without paging.
  const items = [...byTurn.values()].filter(item => canPage || knownTurns.has(item.turn))
  return items.length === 0 ? EMPTY_ITEMS : items.sort((left, right) => left.turn - right.turn)
}
