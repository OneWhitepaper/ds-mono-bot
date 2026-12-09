import { createElement as h, useEffect, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { Choice, SettingSection, StatusAlert, Switch } from '../../../ds-bot/src/client/ui/controls.js'

const TODO = '@deepseek-ai/dsh-tool-todo'
const SUBAGENT = '@deepseek-ai/dsh-tool-subagent-control'
const presetOrder = scope => scope === 'host' ? 0 : scope === 'standard' ? 1 : 2
const reminderFields = [
  { key: 'intervalSteps', label: 'Reminder interval (completed steps)', min: 1, fallback: 64 },
  { key: 'maxReminderChars', label: 'Maximum reminder characters', min: 1024, fallback: 16384 },
]
const conflictMessage = 'Runtime options changed elsewhere. Discard your edits and try again.'

function runtimePresets(data, agent) {
  const presets = new Map()
  for (const item of Array.isArray(data.items) ? data.items : []) {
    if (item.moduleName !== TODO && !(agent && item.moduleName === SUBAGENT)) continue
    const rows = presets.get(item.scope) ?? []
    rows.push(item)
    presets.set(item.scope, rows)
  }
  return [...presets].sort(([a], [b]) => presetOrder(a) - presetOrder(b) || a.localeCompare(b))
}

function draftOf(item) {
  if (item.moduleName === SUBAGENT) return { interrupt: item.values?.interrupt !== false }
  const reminder = item.values?.reminder
  return {
    enabled: reminder?.enabled === true,
    intervalSteps: String(reminder?.intervalSteps ?? 64),
    maxReminderChars: String(reminder?.maxReminderChars ?? 16384),
  }
}

const validNumber = (value, min) => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) >= min
const validDraft = (item, draft) => item.moduleName === SUBAGENT || reminderFields.every(({ key, min }) => validNumber(draft[key], min))

function saveBody(item, { revision, value }) {
  return { id: item.id, expectedRevision: revision, values: item.moduleName === SUBAGENT
    ? { interrupt: value.interrupt }
    : { reminder: { enabled: value.enabled, intervalSteps: Number(value.intervalSteps), maxReminderChars: Number(value.maxReminderChars) } } }
}

function withoutDrafts(drafts, ids) {
  const next = new Map(drafts)
  for (const id of ids) next.delete(id)
  return next
}

function RuntimeOptionFields({ item, draft, disabled, onChange }) {
  const todo = item.moduleName === TODO
  const title = t(todo ? 'Task progress reminders' : 'Subagent interruption')
  const description = t(todo ? 'Remind the agent to update unfinished tasks' : 'Applies to newly started agents using this preset.')
  const toggle = next => {
    if (!todo) { onChange({ interrupt: next }); return }
    const value = { ...draft, enabled: next }
    if (!next) {
      const saved = draftOf(item)
      for (const { key, min, fallback } of reminderFields) {
        if (!validNumber(value[key], min)) value[key] = validNumber(saved[key], min) ? saved[key] : String(fallback)
      }
    }
    onChange(value)
  }
  return h('section', { 'data-runtime-option': item.id },
    h('div', { className: 'bt-set-row' },
      h('div', { className: 'bt-set-copy' },
        h('h3', { className: 'dsb-runtime-heading' }, title),
        h('span', { className: 'bt-set-hint' }, description)),
      h('div', { className: 'bt-set-control' },
        h(Switch, { label: title, on: todo ? draft.enabled : draft.interrupt, disabled, onChange: toggle }))),
    todo ? h('div', { className: 'dsb-runtime-fields' }, reminderFields.map(({ key, label, min }) =>
      h('label', { key }, t(label), h('input', {
        className: 'bt-input', type: 'number', min, step: 1, value: draft[key], disabled: disabled || !draft.enabled,
        onChange: event => onChange({ ...draft, [key]: event.target.value }),
      })))) : null)
}

export function RuntimeOptionsSettings({ readOnly = false, agent = false, refresh = 0 }) {
  const [data, setData] = useState(null)
  const [selection, setSelection] = useState(null)
  const [drafts, setDrafts] = useState(() => new Map())
  const [loadingError, setLoadingError] = useState('')
  const [feedback, setFeedback] = useState(null)
  const [busy, setBusy] = useState(false)
  const [reload, setReload] = useState(0)
  const saving = useRef(false)
  const readVersion = useRef(0)

  useEffect(() => {
    if (saving.current) return undefined
    const version = ++readVersion.current
    let stopped = false
    void call('engine-runtime-options').then(result => {
      if (stopped || version !== readVersion.current) return
      setData(result ?? { available: false })
      setLoadingError('')
    }, failure => {
      if (stopped || version !== readVersion.current) return
      if (failure?.code === 'bot/unavailable') {
        setData({ available: false })
        setLoadingError('')
      } else setLoadingError(hostText(failure?.message ?? String(failure)))
    })
    return () => { stopped = true }
  }, [refresh, reload])

  if (!data?.available) {
    return h(StatusAlert, { error: loadingError, notice: t(data ? 'Runtime options are unavailable on this host.' : 'Loading…') })
  }
  const presets = runtimePresets(data, agent)
  if (presets.length === 0) {
    return h(StatusAlert, { error: loadingError, notice: t('No runtime options are available.') })
  }
  const [scope, items] = presets.find(([id]) => id === selection) ?? presets[0]
  const ordered = [...items].sort((a, b) => Number(a.moduleName === TODO) - Number(b.moduleName === TODO))
  const edited = ordered.filter(item => drafts.has(item.id))
  const stale = edited.some(item => {
    const change = drafts.get(item.id)
    return change.revision !== item.revision || change.scope !== item.scope || change.moduleName !== item.moduleName
  })
  const invalid = edited.some(item => !validDraft(item, drafts.get(item.id).value))
  const disabled = readOnly || !data.writable || busy
  const canSave = !disabled && edited.length > 0 && !invalid && !stale
  const currentFeedback = feedback?.scope === scope ? feedback : null
  const error = loadingError || (stale ? t(conflictMessage) : currentFeedback?.error)
  const change = (item, value) => {
    const original = draftOf(item)
    setDrafts(current => {
      if (Object.keys(original).every(key => original[key] === value[key])) return withoutDrafts(current, [item.id])
      const next = new Map(current)
      const previous = current.get(item.id)
      next.set(item.id, previous ? { ...previous, value } : { revision: item.revision, scope, moduleName: item.moduleName, value })
      return next
    })
    setFeedback(null)
  }
  const save = async event => {
    event.preventDefault()
    if (!canSave || saving.current) return
    saving.current = true
    readVersion.current += 1
    setBusy(true)
    setFeedback(null)
    try {
      for (const item of edited) {
        const result = await call('engine-runtime-options-set', saveBody(item, drafts.get(item.id)))
        setData(result)
        setDrafts(current => withoutDrafts(current, [item.id]))
      }
      setFeedback({ scope, notice: t('Settings saved') })
    } catch (failure) {
      setFeedback({ scope, error: failure?.code === 'bot/stale' ? t(conflictMessage) : hostText(failure?.message ?? String(failure)) })
    } finally {
      saving.current = false
      setBusy(false)
      setReload(version => version + 1)
    }
  }
  return h('div', { className: 'dsb-runtime-options', 'data-runtime-options': '' },
    h('div', { className: 'dsb-runtime-presets' },
      h('span', { className: 'bt-note' }, t('Agent preset')),
      h(Choice, { label: t('Agent preset'), value: scope, options: presets.map(([id]) => [id, id]), pick: setSelection, translate: false, disabled: busy })),
    h('form', { onSubmit: save, noValidate: true, 'aria-busy': busy },
      h(SettingSection, { className: 'dsb-runtime-form' },
        ordered.map(item => h(RuntimeOptionFields, {
          key: item.id, item, draft: drafts.get(item.id)?.value ?? draftOf(item), disabled,
          onChange: value => change(item, value),
        })),
        h('div', { className: 'dsb-runtime-actions' },
          h(StatusAlert, {
            error: error || (invalid ? t('Use whole numbers: interval at least 1 and maximum characters at least 1024.') : ''),
            notice: currentFeedback?.notice,
          }),
          edited.length > 0 ? h('button', {
            type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy,
            onClick: () => { setDrafts(current => withoutDrafts(current, edited.map(item => item.id))); setFeedback(null) },
          }, t('Discard')) : null,
          h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: !canSave }, t(busy ? 'Saving…' : 'Save'))))))
}
