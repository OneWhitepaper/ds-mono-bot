import { createElement as h, useEffect, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { Switch } from '../../../ds-bot/src/client/bot-settings.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'

const isTodo = item => item.moduleName === '@deepseek-ai/dsh-tool-todo'

function RuntimeOptionForm({ item, disabled, onSave }) {
  const todo = isTodo(item)
  const value = item.values ?? {}
  const initial = () => todo
    ? { enabled: value.reminder?.enabled === true, intervalSteps: String(value.reminder?.intervalSteps ?? 64), maxReminderChars: String(value.reminder?.maxReminderChars ?? 16384) }
    : { interrupt: value.interrupt !== false }
  const [draft, setDraft] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const busyRef = useRef(false)
  useEffect(() => { setDraft(initial()); setError('') }, [item.revision])
  const change = (key, next) => setDraft(prev => ({ ...prev, [key]: next }))
  const valid = !todo || [draft.intervalSteps, draft.maxReminderChars].every(text => /^\d+$/.test(text) && Number.isSafeInteger(Number(text)))
    && Number(draft.intervalSteps) >= 1 && Number(draft.maxReminderChars) >= 1024
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial())
  const save = async () => {
    if (disabled || busyRef.current || !valid || !dirty) return
    busyRef.current = true
    setBusy(true)
    setError('')
    try {
      await onSave({ id: item.id, expectedRevision: item.revision, values: todo
        ? { reminder: { enabled: draft.enabled, intervalSteps: Number(draft.intervalSteps), maxReminderChars: Number(draft.maxReminderChars) } }
        : { interrupt: draft.interrupt } })
    } catch (failure) { setError(hostText(failure?.message ?? String(failure))) }
    finally { busyRef.current = false; setBusy(false) }
  }
  const number = (key, label, min) => h('label', { className: 'dsb-engine-field-wrap' },
    h('span', { className: 'bt-note' }, t(label)),
    h('input', { type: 'number', min, step: 1, value: draft[key], disabled: disabled || busy,
      'aria-label': t(label), onChange: event => change(key, event.target.value) }))
  return h('section', { className: 'dsb-engine-section', 'data-runtime-option': item.id },
    h('h3', null, t(todo ? 'Task progress reminders' : 'Subagent interruption'), ' · ', item.scope),
    h('div', { className: 'bt-set-row' },
      h('div', { className: 'bt-set-copy' }, h('span', null, t(todo ? 'Remind the agent to update unfinished tasks' : 'Allow interrupt_agent')),
        h('span', { className: 'bt-set-hint' }, t(todo ? 'Advisory reminders are disabled by default and do not complete tasks automatically.' : 'Applies to newly started agents using this preset.'))),
      h(Switch, { label: t(todo ? 'Remind the agent to update unfinished tasks' : 'Allow interrupt_agent'),
        on: todo ? draft.enabled : draft.interrupt, disabled: disabled || busy,
        onChange: next => change(todo ? 'enabled' : 'interrupt', next) })),
    todo ? h('div', { className: 'dsb-engine-inline' }, number('intervalSteps', 'Reminder interval (completed steps)', 1), number('maxReminderChars', 'Maximum reminder characters', 1024)) : null,
    !valid ? h('p', { className: 'bt-danger', role: 'alert' }, t('Use whole numbers: interval at least 1 and maximum characters at least 1024.')) : null,
    error ? h('p', { className: 'bt-danger', role: 'alert' }, error) : null,
    h('div', { className: 'dsb-engine-inline' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || busy || !dirty || !valid, onClick: () => { void save() } }, busy ? t('Saving…') : t('Save')),
      dirty ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => { setDraft(initial()); setError('') } }, t('Discard')) : null))
}

export function RuntimeOptionsSettings({ readOnly = false, agent = false, refresh = 0 }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let stopped = false
    void call('engine-runtime-options').then(result => { if (!stopped) { setData(result); setError('') } }, failure => {
      if (!stopped && failure?.code !== 'bot/unavailable') setError(hostText(failure?.message ?? String(failure)))
    })
    return () => { stopped = true }
  }, [refresh])
  if (!data?.available) return error ? h('p', { className: 'bt-danger', role: 'alert' }, error) : null
  const items = (Array.isArray(data.items) ? data.items : []).filter(item => isTodo(item) || agent && item.moduleName === '@deepseek-ai/dsh-tool-subagent-control')
  return h('div', { 'data-runtime-options': '' }, items.map(item => h(RuntimeOptionForm, {
    key: item.id, item, disabled: readOnly || !data.writable,
    onSave: async body => { const result = await call('engine-runtime-options-set', body); setData(result) },
  })))
}
