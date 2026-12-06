import { createElement as h, memo, useEffect, useId, useState } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { ChevronDownIcon } from '../../../ds-bot/src/client/icons.js'
import { BotMark } from '../../../ds-bot/src/client/mark.js'
import { elapsedLabel } from '../../../ds-bot/src/client/text.js'

function AgentContextGroup({ items, elements, hidden }) {
  const [expanded, setExpanded] = useState(false)
  const bodyId = useId()
  return h('div', { className: 'dsb-agent-process dsb-agent-context-group', hidden },
    h('button', {
      type: 'button', className: 'dsb-agent-context-toggle',
      'aria-expanded': expanded, 'aria-controls': bodyId,
      onClick: () => setExpanded(value => !value),
    }, h(ChevronDownIcon), h('span', null, t('Injected context'))),
    h('div', { id: bodyId, className: 'dsb-agent-context-items', hidden: !expanded },
      items.map(item => h('div', { key: item.key }, elements.get(item.key)))))
}

function turnChildren(section, elements, open) {
  const children = []
  let contexts = []
  const flushContexts = () => {
    if (contexts.length === 0) return
    children.push(h(AgentContextGroup, { key: `context-group:${contexts[0].key}`, items: contexts, elements, hidden: !open }))
    contexts = []
  }
  for (const item of section.items) {
    const element = elements.get(item.key)
    if (item.process && item.row.kind === 'context' && element) {
      contexts.push(item)
      continue
    }
    // Replies, inputs and tool controls keep their own place and identity.
    flushContexts()
    if (element) children.push(h('div', {
      key: item.key,
      className: item.process ? 'dsb-agent-process' : 'dsb-agent-reply',
      hidden: item.process && !open,
    }, element))
  }
  flushContexts()
  return children
}

// Presentation follows DSH ui-chat's TurnProcessNodeView and RunningStatus.
// Keep process children mounted so folding never resets a tool's pending controls.
export const AgentTurnView = memo(function AgentTurnView({ section, elements }) {
  const [expanded, setExpanded] = useState(false)
  const bodyId = useId()
  const hasProcess = section.items.some(item => item.process && elements.has(item.key))
  const open = section.alwaysOpen || expanded
  const settled = section.hasEnd
  const label = section.status === 'failed' ? t('Failed')
    : section.status === 'stopped' ? t('Stopped')
      : section.status === 'completed' && Number.isFinite(section.durationMs)
        ? t('Completed in {duration}', { duration: elapsedLabel(Math.max(1000, section.durationMs)) })
        : section.status === 'completed' ? t('Completed') : t('Finished')
  return h('div', { className: 'dsb-agent-turn', 'data-agent-turn': section.turn },
    settled && section.showHeader !== false ? h('button', {
      type: 'button', className: 'dsb-agent-process-toggle',
      disabled: !hasProcess || section.alwaysOpen,
      'aria-expanded': hasProcess ? open : undefined,
      'aria-controls': hasProcess ? bodyId : undefined,
      onClick: () => setExpanded(value => !value),
    }, h('span', null, label), hasProcess && !section.alwaysOpen ? h(ChevronDownIcon) : null) : null,
    h('div', { id: bodyId, className: 'dsb-agent-turn-items' }, turnChildren(section, elements, open)))
}, (before, after) => {
  if (before.lang !== after.lang) return false
  const a = before.section
  const b = after.section
  if (a.key !== b.key || a.status !== b.status || a.alwaysOpen !== b.alwaysOpen || a.hasEnd !== b.hasEnd || a.showHeader !== b.showHeader
    || a.durationMs !== b.durationMs || a.items.length !== b.items.length) return false
  return a.items.every((item, index) => item.key === b.items[index]?.key && item.process === b.items[index]?.process
    && before.elements.get(item.key) === after.elements.get(item.key))
})

// A separate clock avoids repainting Markdown and finished history on every tick.
export const AgentRunningStatus = memo(function AgentRunningStatus({ startTime, paused = false, waiting = false }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!Number.isFinite(startTime) || paused) return undefined
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [startTime, paused])
  const label = paused ? t('Reconnecting…') : waiting ? t('Waiting for your answer')
    : Number.isFinite(startTime) ? t('Working for {duration}', { duration: elapsedLabel(Math.max(1000, now - startTime)) })
      : t('Working')
  return h('div', { className: 'dsb-agent-running', 'data-paused': paused ? '' : undefined },
    h('span', { className: 'dsb-agent-running-mark', 'aria-hidden': true }, h(BotMark, { bot: { avatar: { shape: 'momo-cat' } }, size: 22, state: paused || waiting ? 'idle' : 'thinking', live: !paused && !waiting })),
    h('span', { className: 'dsb-agent-running-label', 'aria-hidden': true }, label),
    h('span', { className: 'dsb-agent-sr-status', role: 'status', 'aria-live': 'polite', 'aria-atomic': true }, paused ? t('Reconnecting…') : waiting ? t('Waiting for your answer') : t('Working')))
})
