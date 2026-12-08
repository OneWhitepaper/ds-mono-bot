import { createElement as h, memo, useCallback, useLayoutEffect, useMemo, useState } from 'react'
import { redactSecretsForLog } from '../../../ds-bot/src/shared/secret-mask.js'
import { NativeTurnRail } from './native-turn-rail.js'
import { mergeTurnRailItems } from './turn-navigation-items.js'

const PROMPT = '[data-bt-message-role="prompt"]'
const RESPONSE = '[data-bt-message-role="response"][data-bt-message-turn]'
const PROCESS = '[data-agent-turn]'
const ANCHOR = `${PROMPT},${PROCESS},${RESPONSE}:not([data-streaming])`
const EMPTY = []
const INITIAL = { anchors: EMPTY, reading: null }
const visible = node => !node.closest('[hidden]')
const containsAnchor = node => node.nodeType === 1 && (node.matches(ANCHOR) || node.querySelector(ANCHOR) !== null)
const turnOf = row => {
  const turn = row.dataset.btMessageTurn ?? row.dataset.agentTurn
  return /^\d+$/.test(turn ?? '') ? Number(turn) : undefined
}

function transcriptTurns(root, sessionId, isRoom, selector = ANCHOR) {
  const byTurn = new Map()
  for (const row of root?.querySelectorAll(selector) ?? EMPTY) {
    if (!visible(row)) continue
    if (isRoom) {
      if (row.matches(PROMPT)) byTurn.set(byTurn.size + 1, row)
      continue
    }
    if (!row.matches(PROCESS) && row.dataset.btMessageSession !== sessionId) continue
    const turn = turnOf(row)
    if (!Number.isSafeInteger(turn)) continue
    const previous = byTurn.get(turn)
    if (!previous || (row.matches(PROMPT) && !previous.matches(PROMPT))) byTurn.set(turn, row)
  }
  return byTurn
}

export function findTurnAnchor(root, sessionId, turn) {
  if (!Number.isSafeInteger(turn)) return undefined
  return transcriptTurns(root, sessionId, false,
    `[data-bt-message-turn="${turn}"]:is(${PROMPT},${RESPONSE}:not([data-streaming])),[data-agent-turn="${turn}"]`).get(turn)
}

function readingRow(scroller, anchors) {
  if (!anchors.length) return null
  const end = scroller.scrollHeight - scroller.clientHeight
  if (end <= 2 || scroller.scrollTop >= end - 2) return anchors.at(-1)
  if (scroller.scrollTop <= 2) return anchors[0]
  const middle = scroller.getBoundingClientRect().top + scroller.clientHeight / 2 + 1
  let low = 0
  let high = anchors.length
  while (low < high) {
    const index = (low + high) >>> 1
    if (anchors[index].row.getBoundingClientRect().top <= middle) low = index + 1
    else high = index
  }
  return anchors[Math.max(0, low - 1)]
}

function useTranscriptTurns(scrollerRef, sessionId, isRoom) {
  const [snapshot, setSnapshot] = useState(INITIAL)
  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    const column = scroller?.querySelector?.(':scope > .dsb-column')
    if (typeof column?.querySelectorAll !== 'function' || typeof scroller?.addEventListener !== 'function') return undefined
    let anchors = EMPTY
    let collect = true
    let frame = null
    const refresh = () => {
      frame = null
      if (collect) {
        collect = false
        const next = Array.from(transcriptTurns(column, sessionId, isRoom), ([turn, row]) => ({ turn, row }))
        if (next.length !== anchors.length || next.some(({ turn, row }, i) => row !== anchors[i].row || turn !== anchors[i].turn)) anchors = next
      }
      const reading = readingRow(scroller, anchors)
      setSnapshot(prev => prev.anchors === anchors && prev.reading === reading ? prev : { anchors, reading })
    }
    const schedule = () => { if (frame === null) frame = requestAnimationFrame(refresh) }
    const mutation = typeof MutationObserver === 'function' ? new MutationObserver(records => {
      if (records.some(record => record.type === 'attributes'
        ? record.target.matches(RESPONSE)
        : [...record.addedNodes, ...record.removedNodes].some(containsAnchor))) {
        collect = true
        schedule()
      }
    }) : null
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null
    mutation?.observe(column, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-streaming'] })
    resize?.observe(column)
    resize?.observe(scroller)
    scroller.addEventListener('scroll', schedule, { passive: true })
    schedule()
    return () => {
      mutation?.disconnect()
      resize?.disconnect()
      scroller.removeEventListener('scroll', schedule)
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [scrollerRef, sessionId, isRoom])
  return snapshot
}

function excerpt(node, limit) {
  if (!node) return ''
  const text = []
  const visit = part => {
    if (part.nodeType === 3) { text.push(part.nodeValue); return }
    if (part.nodeType !== 1 || part.matches('button,[hidden],[data-text-interaction-exclude],[aria-hidden="true"]')) return
    if (part.matches('.dsb-secret')) { text.push('••••'); return }
    for (const child of part.childNodes) visit(child)
    if (/^(?:BR|P|LI|DIV|PRE|BLOCKQUOTE)$/.test(part.tagName)) text.push(' ')
  }
  visit(node)
  const value = redactSecretsForLog(text.join('')).replace(/\s+/g, ' ').trim()
  return value.length > limit ? `${value.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}…` : value
}

function railPreview(scroller, item) {
  const row = item.anchor.row
  if (!row || !scroller?.contains(row)) return { prompt: item.prompt, response: item.response }
  const turn = turnOf(row)
  const session = row.dataset.btMessageSession
  let reply
  if (Number.isSafeInteger(turn) && session) {
    reply = [...scroller.querySelectorAll(`${RESPONSE}[data-bt-message-turn="${turn}"]:not([data-streaming])`)]
      .findLast(node => node.dataset.btMessageSession === session && visible(node))
  }
  return {
    prompt: item.prompt || excerpt(row.querySelector('.dsb-dsh-user-bubble,.bt-ubody,.bt-ububble'), 50),
    response: item.response || excerpt(reply?.querySelector('.dsb-dsh-asst-body,.bt-bubble'), 120),
  }
}

export const TurnNavigation = memo(function TurnNavigation({
  scrollerRef, sessionId, outline, isRoom, firstSeq, hasMore, hiddenTurns, onJump, busyTurn, landedRow,
}) {
  const { anchors, reading } = useTranscriptTurns(scrollerRef, sessionId, isRoom)
  const items = useMemo(() => {
    const hidden = new Set(hiddenTurns)
    const recorded = Array.isArray(outline) ? outline.filter(entry => entry && !hidden.has(entry.turn)) : EMPTY
    const mounted = hidden.size ? anchors.filter(({ turn }) => !hidden.has(turn)) : anchors
    const mountedTurns = new Set(mounted.map(({ turn }) => turn))
    const unloaded = recorded.filter(entry => mountedTurns.has(entry.turn)
      || (hasMore && (!Number.isSafeInteger(firstSeq) || entry.seq < firstSeq)))
    return mergeTurnRailItems(unloaded, mounted, hasMore)
  }, [anchors, outline, hiddenTurns, firstSeq, hasMore])
  const previewContent = useCallback(item => railPreview(scrollerRef.current, item), [scrollerRef])
  const activeTurn = (landedRow ? anchors.find(item => item.row === landedRow)?.turn : undefined) ?? reading?.turn ?? null
  return h(NativeTurnRail, { items, activeTurn, busyTurn, onNavigate: onJump, scrollerRef, previewContent })
})
