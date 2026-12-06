import { createElement as h, useCallback, useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { NativeSelect } from '../../../ds-bot/src/client/ui/controls.js'
import { canViewSubagent, subagentPath } from './classic-session-data.js'
import { ClassicTrajectory } from './classic-trajectory.js'
import { buildTrajectoryRows, safeTrajectoryBlock } from './classic-trajectory-model.js'
import { safeValue as redactTraceValue } from './session-trace-model.js'

export function useClassicTab() {
  const id = useId()
  const [tab, setTab] = useState('conversation')
  return {
    id, tab, setTab,
    panelProps: panel => ({
      id: `${id}-panel-${panel}`,
      role: 'tabpanel',
      'aria-labelledby': `${id}-tab-${panel}`,
    }),
  }
}

function useSettledCursor(data) {
  const cursor = useSyncExternalStore(data.cursor.subscribe, data.cursor.getSnapshot)
  const [settled, setSettled] = useState(cursor)
  useEffect(() => {
    const timer = setTimeout(() => setSettled(cursor), 300)
    return () => clearTimeout(timer)
  }, [cursor])
  return settled
}

export function ClassicSessionBar({ sessionId, data, tabs, viewedId, onSelect }) {
  const cursor = useSettledCursor(data)
  const [catalog, setCatalog] = useState(null)
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    const request = new AbortController()
    void call('session-subagents', { sessionId }, request.signal).then(value => {
      if (!request.signal.aborted && value?.sessionId === sessionId) setCatalog({ rows: value.descendants ?? [] })
    }, () => {
      if (!request.signal.aborted) setCatalog({ error: true })
    })
    return () => request.abort()
  }, [sessionId, cursor, refresh])

  const rows = catalog?.rows ?? []
  const selected = viewedId && rows.some(row => row.id === viewedId) ? viewedId : viewedId ? '#current' : ''
  const options = [['conversation', t('Conversation')], ['trace', t('Trajectory')]]
  const navigate = event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const target = event.key === 'Home' ? 'conversation' : event.key === 'End' ? 'trace'
      : tabs.tab === 'trace' ? 'conversation' : 'trace'
    tabs.setTab(target)
    event.currentTarget.ownerDocument.getElementById(`${tabs.id}-tab-${target}`)?.focus()
  }
  return h('div', { className: 'dsb-classic-session-bar' },
    h('div', { role: 'tablist', 'aria-label': t('Session views') },
      options.map(([id, label]) => h('button', {
        key: id,
        type: 'button',
        role: 'tab',
        id: `${tabs.id}-tab-${id}`,
        'aria-selected': tabs.tab === id,
        'aria-controls': `${tabs.id}-panel-${id}`,
        tabIndex: tabs.tab === id ? 0 : -1,
        onClick: () => tabs.setTab(id),
        onKeyDown: navigate,
      }, label))),
    h('label', null, t('Subagents'), h(NativeSelect, {
      value: selected,
      onFocus: () => setRefresh(value => value + 1),
      onChange: event => {
        const id = event.target.value
        const path = id ? subagentPath(rows, id) : []
        if (id && path.length === 0) return
        onSelect(path)
      },
    }, h('option', { value: '' }, t('Parent session')),
    selected === '#current' ? h('option', { value: '#current', disabled: true }, t('Subagent session')) : null,
    rows.map(row => {
      const status = row.status === 'running' ? t('Running') : row.status === 'inactive' ? t('Inactive') : t('Unavailable')
      const detail = row.external ? t('External') : status
      return h('option', { key: row.id, value: row.id, disabled: !canViewSubagent(row) },
        `${'  '.repeat(Math.max(0, row.depth - 1))}${row.title || row.agentName || row.id} · ${detail}`)
    }),
    !rows.length ? h('option', { disabled: true }, !catalog ? t('Loading…') : catalog.error ? t('Unavailable') : t('No subagents')) : null)))
}

export function ClassicPromptTrace({ sessionId, parent, mode, data, active, panelProps }) {
  return h('section', { ...panelProps, hidden: !active, tabIndex: 0, className: 'dsb-classic-trace' },
    active ? h(Trajectory, { sessionId, parent, mode, data }) : null)
}

const LOADING_TRAJECTORY = { loading: true }

function Trajectory({ sessionId, parent, mode, data }) {
  const snapshot = useSyncExternalStore(data.trajectory.subscribe, data.trajectory.getSnapshot)
  const state = snapshot && snapshot.sessionId === sessionId && snapshot.parent === parent && snapshot.mode === mode ? snapshot : LOADING_TRAJECTORY
  const rows = useMemo(() => buildTrajectoryRows(state.events ?? []), [state.events])
  const renderModelInput = useCallback(({ turn, step }) => Number.isSafeInteger(turn) && turn > 0 && Number.isSafeInteger(step) && step > 0
    ? h(RecordedModelInput, { key: `${turn}:${step}`, sessionId, turn, step }) : null, [sessionId])
  return h(ClassicTrajectory, { rows, state, renderModelInput: parent ? undefined : renderModelInput })
}

function RecordedModelInput({ sessionId, turn, step }) {
  const [open, setOpen] = useState(false)
  return h('details', {
    className: 'dsb-classic-trace-model-input',
    'data-trajectory-model-input': '',
    onToggle: event => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open) },
  }, h('summary', null, t('Recorded model input')),
  open ? h(RecordedModelInputBody, { sessionId, turn, step }) : null)
}

function RecordedModelInputBody({ sessionId, turn, step }) {
  const [result, setResult] = useState(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const request = new AbortController()
    void call('session-trace', { sessionId, turn, step }, request.signal).then(value => {
      if (request.signal.aborted) return
      if (value?.sessionId !== sessionId || value.selected?.turn !== turn || value.selected?.step !== step) {
        setResult({ error: true })
        return
      }
      setResult({ prompt: value.prompt ? safePrompt(value.prompt) : null })
    }).catch(() => {
      if (!request.signal.aborted) setResult({ error: true })
    })
    return () => request.abort()
  }, [sessionId, turn, step, attempt])
  if (!result) return h('p', { role: 'status' }, t('Loading…'))
  if (result.prompt) return h(RecordedPrompt, { prompt: result.prompt })
  return h('p', { role: result.error ? 'alert' : 'status' },
    t(result.error ? 'Couldn’t load the prompt trace.' : 'This step’s prompt has not been recorded yet.'), ' ',
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { setResult(null); setAttempt(n => n + 1) } }, t('Retry')))
}

function safePrompt({ header, system, messages, omitted }) {
  const safeMessage = item => ({
    id: item?.id,
    role: ['system', 'developer', 'assistant', 'tool', 'user'].includes(item?.role) ? item.role : '',
    content: Array.isArray(item?.content) ? item.content.map(block => safeTrajectoryBlock(block, { chars: 256 * 1024, nodes: 500 })) : [],
  })
  return {
    header: header ? redactTraceValue(header, { chars: 128 * 1024, nodes: 3000 }) : null,
    system: system ? safeMessage(system) : null,
    messages: Array.isArray(messages) ? messages.map(safeMessage) : [],
    omitted: { header: Boolean(omitted?.header), system: Boolean(omitted?.system), messages: Number(omitted?.messages) || 0 },
  }
}

function RecordedPrompt({ prompt }) {
  const { header, messages, omitted, system } = prompt
  const incomplete = omitted.header || omitted.system || omitted.messages > 0
  return h('div', null,
    incomplete ? h('p', { className: 'dsb-classic-trace-notice' }, t('Some prompt data was omitted because of size limits.')) : null,
    header ? h('details', { className: 'dsb-classic-trace-entry' },
      h('summary', null, t('Request configuration')),
      h('pre', null, JSON.stringify(header, null, 2))) : null,
    system && !messages.some(message => system.id != null && message.id === system.id) ? h('details', { className: 'dsb-classic-trace-entry' },
      h('summary', null, t('System prompt')),
      renderPromptBlocks(system.content)) : null,
    messages.map((message, index) => h('article', {
      key: message.id ?? index,
      className: 'dsb-classic-trace-entry',
    }, h('h3', null, t(message.role.charAt(0).toUpperCase() + message.role.slice(1))), renderPromptBlocks(message.content))))
}

const renderPromptBlocks = blocks => blocks?.map((block, i) => h('pre', { key: i }, block?.type === 'text' ? block.text : JSON.stringify(block, null, 2)))

export function ClassicStatsFooter({ data }) {
  const stats = useSyncExternalStore(data.stats.subscribe, data.stats.getSnapshot)
  const { tokenUsage, contextPressure, sessionStats } = stats?.values ?? {}
  const number = (n, digits = 0) => Number.isFinite(n) ? n.toLocaleString(undefined, { maximumFractionDigits: digits }) : '—'
  const duration = ms => Number.isFinite(ms) ? `${number(ms / 1000, 2)} s` : '—'
  const average = sessionStats?.ttftSteps > 0 ? sessionStats.ttftMs / sessionStats.ttftSteps : null
  const metrics = [
    ['Uncached input', number(tokenUsage?.uncachedInputTokens)],
    ['Output tokens', number(tokenUsage?.outputTokens)],
    ['Cache read', number(tokenUsage?.cacheReadTokens)],
    ['Cache write', number(tokenUsage?.cacheWriteTokens)],
    ['Context window', Number.isFinite(contextPressure?.percent) ? `${number(contextPressure.percent)}%` : '—'],
    ['Model time', duration(sessionStats?.llmMs)],
    ['Tool time', duration(sessionStats?.toolMs)],
    ['Avg. first token', duration(average)],
  ]
  return h('footer', { className: 'dsb-classic-stats', 'aria-label': t('Session statistics') },
    h('dl', null, metrics.map(([label, value]) => h('div', { key: label }, h('dt', null, t(label)), h('dd', null, value)))))
}
