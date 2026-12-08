import { createElement as h, useEffect, useId, useState, useSyncExternalStore } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { FolderIcon } from '../../../ds-bot/src/client/icons.js'
import { PopoverMenu, useAnchoredMenu } from '../../../ds-bot/src/client/ui/popover.js'
import { safeTrajectoryBlock } from './classic-trajectory-model.js'
import { safeValue as redactTraceValue } from './session-trace-model.js'

export function ClassicRecordedModelInput({ sessionId, turn, step }) {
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

export function ClassicStatsFooter({ data, workDir }) {
  const statsId = useId()
  const menu = useAnchoredMenu(264)
  const stats = useSyncExternalStore(data.stats.subscribe, data.stats.getSnapshot)
  const { tokenUsage, contextPressure, sessionStats } = stats?.values ?? {}
  const number = (n, digits = 0) => Number.isFinite(n) ? n.toLocaleString(undefined, { maximumFractionDigits: digits }) : '—'
  const duration = ms => Number.isFinite(ms) ? `${number(ms / 1000, 2)} s` : '—'
  const average = sessionStats?.ttftSteps > 0 ? sessionStats.ttftMs / sessionStats.ttftSteps : null
  const context = Number.isFinite(contextPressure?.percent) ? `${number(contextPressure.percent)}%` : '—'
  const modelTime = duration(sessionStats?.llmMs)
  const metrics = [
    ['Uncached input', number(tokenUsage?.uncachedInputTokens)],
    ['Output tokens', number(tokenUsage?.outputTokens)],
    ['Cache read', number(tokenUsage?.cacheReadTokens)],
    ['Cache write', number(tokenUsage?.cacheWriteTokens)],
    ['Context window', context],
    ['Model time', modelTime],
    ['Tool time', duration(sessionStats?.toolMs)],
    ['Avg. first token', duration(average)],
  ]
  const folder = typeof workDir === 'string' && workDir ? workDir.split(/[\\/]/).filter(Boolean).at(-1) || workDir : ''
  return h('footer', { className: 'dsb-classic-stats', 'aria-label': t('Session statistics') },
    folder ? h('span', { className: 'dsb-classic-stats-workspace', title: workDir }, h(FolderIcon), h('span', null, folder)) : null,
    h('button', {
      ref: menu.button, type: 'button', className: 'dsb-classic-stats-trigger',
      'aria-label': t('Session statistics'), title: t('Session statistics'),
      'aria-expanded': menu.isOpen, 'aria-controls': menu.shownPlace ? statsId : undefined,
      onClick: menu.isOpen ? menu.close : menu.open,
    }, h('span', null, t('Context window'), ' ', h('strong', null, context)),
    h('span', null, t('Model time'), ' ', h('strong', null, modelTime))),
    h(PopoverMenu, {
      id: statsId, className: 'dsb-classic-stats-popover', place: menu.shownPlace, leaving: menu.leaving,
      menuRef: menu.menu, role: 'region', label: t('Session statistics'),
    }, h('dl', { className: 'dsb-classic-stats-metrics' },
      metrics.map(([label, value]) => h('div', { key: label }, h('dt', null, t(label)), h('dd', null, value))))))

}
