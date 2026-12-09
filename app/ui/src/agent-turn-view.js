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

const TOOL_ACTIVITY = new Map([
  ['read', 'Read file'], ['read_file', 'Read file'], ['read_image', 'Read image'],
  ['grep', 'Search'], ['glob', 'Search'], ['web_search', 'Web search'], ['web_fetch', 'Web fetch'],
  ['write', 'Edit'], ['write_file', 'Edit'], ['edit', 'Edit'], ['edit_file', 'Edit'],
  ['apply_patch', 'Edit'], ['str_replace_editor', 'Edit'],
  ['bash', 'Command'], ['pwsh', 'Command'], ['run_code', 'Run code'],
  ['skill', 'Skill'], ['todo_write', 'Tasks'],
  ['subagent', 'Subagent'], ['subagent_fork', 'Subagent'], ['wait_agent', 'Subagent'],
  ['send_message', 'Subagent'], ['list_agents', 'Subagent'], ['spawn_teammate', 'Subagent'],
  ['list_subagent_models', 'Subagent'], ['interrupt_agent', 'Subagent'],
])

function summarizeWork(items) {
  const counts = new Map()
  const visits = new Set()
  const add = label => counts.set(label, (counts.get(label) ?? 0) + 1)
  for (const { row, mode } of items) {
    if (row.kind !== 'tool') {
      add(mode === 'reply' ? 'Progress' : mode === 'reasoning' ? 'Thought it through' : 'Context')
      continue
    }
    const countCall = (block, fallbackName, fallbackId) => {
      const id = block?.callId || fallbackId
      if (id && visits.has(id)) return
      if (id) visits.add(id)
      add(TOOL_ACTIVITY.get(block?.name || block?.call?.name || fallbackName) ?? 'Tool call')
      if (Array.isArray(block?.subCalls)) for (const call of block.subCalls) countCall(call)
    }
    countCall(row.block, row.toolName, row.callId)
  }
  return [...counts].map(([label, count]) => count === 1 ? t(label) : `${t(label)} ×${count}`).join(' · ')
}

function hasPendingCall(block) {
  return block?.phase === 'start' || block?.phase === 'preparing'
    || (Array.isArray(block?.subCalls) && block.subCalls.some(hasPendingCall))
}

function AgentWorkGroup({ items, elements, hidden, running }) {
  const [expanded, setExpanded] = useState(false)
  const bodyId = useId()
  const children = []
  let hasLiveWork = false
  let contexts = []
  const flushContexts = () => {
    if (contexts.length === 0) return
    children.push(h(AgentContextGroup, {
      key: `context-group:${contexts[0].key}`, items: contexts, elements, hidden: !expanded,
    }))
    contexts = []
  }
  for (const item of items) {
    if (item.row.kind === 'context') {
      contexts.push(item)
      continue
    }
    flushContexts()
    const { row } = item
    const live = running && (
      (row.kind === 'tool' && (row.phase === 'start' || row.phase === 'preparing' || hasPendingCall(row.block)))
      || (row.kind === 'assistant' && row.streaming)
    )
    hasLiveWork ||= live
    children.push(h('div', {
      key: item.key,
      className: item.mode === 'reply' ? 'dsb-agent-work-note' : undefined,
      hidden: !expanded && !live,
    }, elements.get(item.key)))
  }
  flushContexts()
  return h('div', { className: 'dsb-agent-process dsb-agent-work-group', hidden },
    h('button', {
      type: 'button', className: 'dsb-agent-work-toggle',
      'aria-expanded': expanded, 'aria-controls': bodyId,
      onClick: () => setExpanded(value => !value),
    }, h(ChevronDownIcon),
    h('span', { className: 'dsb-agent-work-title' }, t('Work log')),
    h('span', { className: 'dsb-agent-work-summary' }, summarizeWork(items))),
    h('div', { id: bodyId, className: 'dsb-agent-work-items', hidden: !expanded && !hasLiveWork }, children))
}

function turnChildren(section, elements, open) {
  const children = []
  let work = []
  const flushWork = () => {
    if (work.length === 0) return
    const items = work.filter(item => elements.has(item.key))
    if (items.length > 0) {
      const Group = items.every(item => item.row.kind === 'context') ? AgentContextGroup : AgentWorkGroup
      children.push(h(Group, {
        key: `work:${work[0].key}`, items, elements, hidden: !open, running: section.status === 'running',
      }))
    }
    work = []
  }
  for (const item of section.items) {
    if (item.process) {
      work.push(item)
      continue
    }
    const element = elements.get(item.key)
    if (!element) continue
    flushWork()
    children.push(h('div', { key: item.key, className: 'dsb-agent-reply' }, element))
  }
  flushWork()
  return children
}

export function revealAgentWork(row) {
  if (!row.closest?.('[hidden]')) return
  const group = row.closest('.dsb-agent-work-group')
  if (!group) return
  if (group.hidden) {
    group.closest('.dsb-agent-turn')?.querySelector(':scope > .dsb-agent-process-toggle[aria-expanded=false]')?.click()
  }
  group.querySelector(':scope > .dsb-agent-work-toggle[aria-expanded=false]')?.click()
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
      'data-status': section.status,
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
