import { createElement as h, useCallback, useEffect, useId, useRef, useState } from 'react'
import { dateLocale, t } from '../../../ds-bot/src/client/i18n.js'
import { ClockIcon, CloseIcon, ListCheckIcon, PencilIcon, PlusIcon, SearchIcon } from '../../../ds-bot/src/client/icons.js'
import { nextText, timingText } from '../../../ds-bot/src/client/schedules.js'
import { NativeSelect } from '../../../ds-bot/src/client/ui/controls.js'
import { taskDraft, taskPatch } from './agent-automation-form.js'

const TIMINGS = [['daily', 'Daily'], ['weekly', 'Weekly'], ['every', 'Fixed interval'], ['at', 'Once at a time'],
  ['after', 'Once after a delay'], ['cron', 'Cron'], ['rrule', 'Recurrence rule (RRULE)']]
const STATUSES = [['all', 'All tasks'], ['active', 'Active'], ['paused', 'Paused'], ['ended', 'Schedule ended']]
const TARGETS = [['session', 'Existing session'], ['new_once', 'Create and reuse a session'], ['new', 'New session each time']]
const DAYS = [1, 2, 3, 4, 5, 6, 7]
const message = (failure, fallback = 'The task could not be updated.') => failure?.message ?? t(fallback)
const localDate = value => {
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Intl.DateTimeFormat(dateLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(time) : '—'
}
const sessionTitle = row => row && !row.blank ? row.displayTitle || row.title || t('New session') : t('New session')
const optionOf = ([value, label]) => h('option', { key: value, value }, t(label))
const select = (props, options) => h(NativeSelect, { className: 'bt-input', ...props }, options)
const button = (label, props = {}, Icon) => h('button', {
  type: 'button', className: `bt-soft bt-soft-sm${Icon ? ' bt-with-icon' : ''}`, ...props,
}, Icon ? h(Icon) : null, t(label))
const field = (label, control) => h('label', { className: 'dsb-auto-field' }, h('span', null, t(label)), control)

function Modal({ title, onClose, disabled = false, children }) {
  const dialog = useRef(null)
  const labelId = useId()
  useEffect(() => {
    const node = dialog.current
    const trigger = document.activeElement
    node?.showModal()
    return () => {
      node?.close()
      if (trigger?.isConnected) trigger.focus()
    }
  }, [])
  return h('dialog', { className: 'dsb-auto-dialog', ref: dialog, 'aria-labelledby': labelId,
    onCancel: event => { event.preventDefault(); if (!disabled) onClose() },
  },
  h('div', { className: 'dsb-auto-dialog-head' },
    h('h2', { id: labelId }, t(title)),
    h('button', { type: 'button', className: 'bt-icon-btn', disabled, 'aria-label': t('Close'), onClick: onClose }, h(CloseIcon))),
  children)
}

function TimingFields({ draft, set, disabled }) {
  const input = (key, props = {}) => h('input', {
    className: 'bt-input', required: true, value: draft[key], onChange: ({ target }) => set(key, target.value), ...props,
  })
  const timezone = field('Time zone', input('zone', { placeholder: 'Asia/Shanghai', maxLength: 100 }))
  const clock = field('Time', input('clock', { type: 'text', placeholder: '09:00', pattern: '[0-9]{2}:[0-9]{2}(:[0-9]{2}(\\.[0-9]{1,3})?)?' }))
  switch (draft.kind) {
    case 'daily': return h('div', { className: 'dsb-auto-form-grid' }, clock, timezone)
    case 'weekly': return h('div', { className: 'dsb-auto-form-grid' }, clock, timezone,
      h('fieldset', { className: 'dsb-auto-weekdays' },
        h('legend', null, t('Days of the week')),
        h('div', null, DAYS.map(day => {
          const label = new Intl.DateTimeFormat(dateLocale(), { weekday: 'short', timeZone: 'UTC' }).format(Date.UTC(2024, 0, day))
          const checked = draft.weekdays.includes(day)
          return h('label', { key: day }, h('input', { type: 'checkbox', disabled, checked,
            onChange: () => set('weekdays', checked ? draft.weekdays.filter(value => value !== day) : [...draft.weekdays, day].sort()),
          }), h('span', null, label))
        }))))
    case 'at': return field('Local date and time', input('at', { type: 'datetime-local' }))
    case 'after': return field('Delay in seconds', input('afterSeconds', { type: 'number', min: 1 }))
    case 'every': return field('Interval in seconds', input('everySeconds', { type: 'number', min: 60 }))
    case 'cron': return h('div', { className: 'dsb-auto-form-grid' }, field('Cron expression', input('expression', { placeholder: '0 9 * * 1-5', maxLength: 500 })), timezone)
    case 'rrule': return field('Recurrence rule (RRULE)', h('textarea', {
      className: 'bt-input', value: draft.rrule, rows: 3, required: true,
      placeholder: 'DTSTART:20261201T090000Z\nRRULE:FREQ=DAILY', onChange: ({ target }) => set('rrule', target.value),
    }))
    default: return null
  }
}

function TaskEditor({ task, sessionId, sessions, workspaces, call, onClose, onSaved }) {
  const [initial] = useState(() => taskDraft(task, sessionId))
  const [draft, setDraft] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState(null)
  const set = (key, value) => setDraft(prev => ({ ...prev, [key]: value }))
  const patch = taskPatch(draft, task ? initial : null)
  const isExisting = draft.targetKind === 'session'
  const knownTarget = sessions.some(row => row.id === draft.targetSessionId)
  const canSave = draft.title.trim() && draft.prompt.trim() && (!isExisting || draft.targetSessionId)
    && (draft.kind !== 'weekly' || draft.weekdays.length > 0) && Object.keys(patch).length > 0

  const save = async (event) => {
    event.preventDefault()
    if (!canSave || busy || failure?.code === 'bot/stale') return
    setBusy(true)
    setFailure(null)
    try {
      if (task) await call('agent-automations-edit', { id: task.id, expectedUpdatedAt: task.updatedAt ?? null, sessionId, patch })
      else await call('agent-automations-create', { sessionId, ...patch })
      onSaved(task ? 'Task updated.' : 'Task created.')
    } catch (error) {
      setFailure(error)
    } finally {
      setBusy(false)
    }
  }

  return h(Modal, { title: task ? 'Edit task' : 'New task', onClose, disabled: busy },
    h('form', { onSubmit: save },
      h('fieldset', { className: 'dsb-auto-form', disabled: busy },
        field('Task name', h('input', { className: 'bt-input', value: draft.title, maxLength: 120, required: true, autoFocus: true,
          onChange: ({ target }) => set('title', target.value), placeholder: t('Give the task a name'),
        })),
        field('Task instructions', h('textarea', { className: 'bt-input', value: draft.prompt, rows: 4, required: true,
          onChange: ({ target }) => set('prompt', target.value), placeholder: t('Enter what the agent should do.'),
        })),
        field('Schedule', select({ value: draft.kind, onChange: ({ target }) => set('kind', target.value) }, TIMINGS.map(optionOf))),
        h(TimingFields, { draft, set, disabled: busy }),
        h('div', { className: 'dsb-auto-form-grid' },
          field('Deliver to', select({ value: draft.targetKind, onChange: ({ target }) => set('targetKind', target.value) }, TARGETS.map(optionOf))),
          isExisting
            ? field('Session', select({ value: draft.targetSessionId, required: true, onChange: ({ target }) => set('targetSessionId', target.value) }, [
              h('option', { key: 'empty', value: '' }, t('Choose a session')),
              !knownTarget && draft.targetSessionId ? h('option', { key: 'current', value: draft.targetSessionId }, t('Current delivery session')) : null,
              ...sessions.map(row => h('option', { key: row.id, value: row.id }, sessionTitle(row))),
            ]))
            : field('Working folder', select({ value: draft.workspaceId, onChange: ({ target }) => set('workspaceId', target.value) }, [
              h('option', { key: 'default', value: '' }, t('Team workspace')),
              ...workspaces.map(row => h('option', { key: row.id, value: row.id }, row.title)),
            ])))),
      failure ? h('p', { className: 'dsb-auto-error', role: 'alert' }, message(failure)) : null,
      h('div', { className: 'dsb-auto-dialog-actions' },
        button('Cancel', { onClick: onClose, disabled: busy }),
        button(task ? 'Save' : 'Create task', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: !canSave || busy || failure?.code === 'bot/stale' }))))
}

function DeliveryHistory({ task, call, subscribe, onClose, onOpenSession, readOnly }) {
  const [page, setPage] = useState(null)
  const [failure, setFailure] = useState(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [opening, setOpening] = useState(null)
  const current = useRef(null)
  const load = useCallback(async (before) => {
    current.current?.abort()
    const request = new AbortController()
    current.current = request
    setLoadingMore(before !== undefined)
    setFailure(null)
    try {
      const result = await call('agent-automations-history', { id: task.id, before }, request.signal)
      if (!request.signal.aborted) setPage(previous => ({ ...result, records: before ? [...(previous?.records ?? []), ...result.records] : result.records }))
    } catch (error) {
      if (!request.signal.aborted) setFailure(error)
    } finally {
      if (!request.signal.aborted) setLoadingMore(false)
    }
  }, [call, task.id])

  useEffect(() => {
    void load()
    const off = subscribe?.(event => { if (event === 'agent-automations' || event === 'hello') void load() })
    return () => { current.current?.abort(); off?.() }
  }, [load, subscribe])

  const open = async ({ messageId, targetSessionId, needsAdoption }) => {
    setOpening(messageId)
    setFailure(null)
    try {
      const sessionId = needsAdoption
        ? (await call('agent-automations-open', { id: task.id, messageId, sessionId: targetSessionId })).sessionId
        : targetSessionId
      await onOpenSession?.(sessionId)
    } catch (error) { setFailure(error) }
    finally { setOpening(null) }
  }

  return h(Modal, { title: 'Delivery history', onClose, disabled: opening !== null },
    h('p', { className: 'dsb-auto-history-task' }, task.title),
    h('p', { className: 'dsb-auto-muted' }, t('A delivery means the instruction reached the session. It does not mean the agent finished the task.')),
    failure ? h('p', { className: 'dsb-auto-error', role: 'alert' }, message(failure)) : null,
    failure && !opening ? button('Refresh', { onClick: () => { void load() } }) : null,
    !page && !failure ? h('p', { role: 'status', className: 'dsb-auto-muted' }, t('Loading…')) : null,
    page && page.records.length === 0 ? h('p', { className: 'dsb-auto-muted' }, t('No deliveries yet.')) : null,
    page?.records.length > 0 ? h('ol', { className: 'dsb-auto-receipts' }, page.records.map(record => h('li', { key: record.messageId },
      h('div', { className: 'dsb-auto-receipt-top' },
        h('time', { dateTime: record.deliveredAt }, localDate(record.deliveredAt)),
        record.canOpen && (!readOnly || !record.needsAdoption) && onOpenSession
          ? button('Open session', { disabled: opening !== null, onClick: () => { void open(record) } }) : null),
      record.prompt ? h('p', null, record.prompt) : null))) : null,
    page?.earlierRecordsUnavailable || page?.earlierRecordsPruned
      ? h('p', { className: 'dsb-auto-muted' }, t('Some older deliveries are unavailable.')) : null,
    page?.nextBefore ? button('Load older deliveries', { disabled: loadingMore, onClick: () => { void load(page.nextBefore) } }) : null)
}

function TaskRow({ task, sessions, readOnly, busy, onEdit, onDelete, onHistory, onPause, onRun }) {
  const target = TARGETS.find(([kind]) => kind === task.target?.kind)?.[1]
  const row = sessions.find(entry => entry.id === task.target?.sessionId)
  const enabled = task.status === 'active'
  const ended = task.status === 'ended'
  return h('li', { className: 'dsb-auto-task' },
    h('div', { className: 'dsb-auto-task-icon', 'data-status': task.status }, h(ClockIcon)),
    h('div', { className: 'dsb-auto-task-main' },
      h('div', { className: 'dsb-auto-task-title' }, h('h2', null, task.title),
        h('span', { className: 'dsb-auto-status', 'data-status': task.status }, t(enabled ? 'Active' : ended ? 'Schedule ended' : 'Paused'))),
      h('p', { className: 'dsb-auto-prompt' }, task.prompt),
      h('div', { className: 'dsb-auto-task-details' },
        h('span', null, timingText(task)),
        h('span', null, t(target ?? 'Session'), row ? ` · ${sessionTitle(row)}` : ''),
        h('span', null, nextText(task)),
        task.lastDelivery ? h('span', null, t('Last delivery: {time}', { time: localDate(task.lastDelivery.deliveredAt) })) : null)),
    h('div', { className: 'dsb-auto-task-actions' },
      button('History', { onClick: onHistory }, ListCheckIcon),
      readOnly ? null : button('Edit', { disabled: busy, onClick: onEdit }, PencilIcon),
      readOnly || ended ? null : button(enabled ? 'Pause' : 'Resume', { disabled: busy, onClick: onPause }),
      readOnly ? null : button('Run now', { disabled: busy || task.executionActive === true, onClick: onRun }),
      readOnly ? null : button('Delete', { disabled: busy, onClick: onDelete })))
}

export function AgentAutomationsPage({ call, readOnly = false, sessionId, sessions = [], onOpenSession, onStartDraft, subscribe }) {
  const [view, setView] = useState(null)
  const [loadError, setLoadError] = useState(null)
  const [status, setStatus] = useState('all')
  const [query, setQuery] = useState('')
  const [panel, setPanel] = useState(null)
  const [busy, setBusy] = useState(null)
  const [notice, setNotice] = useState(null)
  const [drafting, setDrafting] = useState(false)
  const current = useRef(null)
  const load = useCallback(async () => {
    current.current?.abort()
    const request = new AbortController()
    current.current = request
    try {
      const result = await call('agent-automations-list', {}, request.signal)
      if (!request.signal.aborted) { setView(result); setLoadError(null) }
    } catch (error) {
      if (!request.signal.aborted) setLoadError(error)
    }
  }, [call])

  useEffect(() => {
    void load()
    const off = subscribe?.(event => { if (event === 'agent-automations' || event === 'hello') void load() })
    const timer = setInterval(() => { if (!document.hidden) void load() }, 30_000)
    return () => { current.current?.abort(); off?.(); clearInterval(timer) }
  }, [load, subscribe])

  const saveDone = (text) => {
    setPanel(null)
    setNotice({ text: t(text) })
    void load()
  }
  const action = async (kind, task, patch) => {
    if (busy || readOnly) return
    setBusy(task.id)
    setNotice(null)
    try {
      const result = await call(`agent-automations-${kind}`, { id: task.id, sessionId, expectedUpdatedAt: task.updatedAt ?? null, patch })
      if (kind === 'delete') saveDone('Task deleted.')
      else {
        const text = kind === 'run' ? (result.status === 'pending' ? 'A delivery is already pending.' : 'Instruction delivered to the session.')
          : patch.active ? 'Task resumed.' : 'Task paused.'
        setNotice({ text: t(text) })
        void load()
      }
    } catch (error) {
      if (kind === 'delete') setPanel(previous => previous ? { ...previous, error } : previous)
      else setNotice({ text: message(error), error: true })
      void load()
    } finally {
      setBusy(null)
    }
  }

  const startDraft = async () => {
    if (drafting || readOnly || !view?.available || !onStartDraft) return
    setDrafting(true)
    setNotice(null)
    try {
      if (!await onStartDraft()) setNotice({ text: t('Could not open a session for this automation.'), error: true })
    } catch (failure) {
      setNotice({ text: message(failure, 'Could not open a session for this automation.'), error: true })
    } finally {
      setDrafting(false)
    }
  }

  const needle = query.trim().toLocaleLowerCase()
  const tasks = view?.tasks ?? []
  const shown = tasks.filter(task => (status === 'all' || status === task.status)
    && (!needle || `${task.title}\n${task.prompt}`.toLocaleLowerCase().includes(needle)))
  const preferred = sessions.some(row => row.id === sessionId) ? sessionId : sessions[0]?.id
  const close = () => setPanel(null)
  return h('section', { className: 'dsb-engine-page dsb-auto-page', 'aria-label': t('Scheduled tasks') },
    h('header', { className: 'dsb-auto-heading' },
      h('div', null, h('h1', null, t('Scheduled tasks')),
        h('p', { className: 'dsb-auto-muted' }, t('Give MoMo agent instructions to run once or on a schedule.'))),
      h('div', { className: 'dsb-auto-heading-actions' },
        button('Refresh', { onClick: () => { void load() } }),
        !readOnly && onStartDraft ? button('Draft in chat', { onClick: () => { void startDraft() }, disabled: drafting || !view?.available }, PencilIcon) : null,
        !readOnly ? button('New task', { className: 'bt-send bt-soft-sm bt-with-icon', onClick: () => setPanel({ kind: 'edit' }), disabled: drafting || !view?.canCreate }, PlusIcon) : null)),
    loadError ? h('p', { role: 'alert', className: 'dsb-auto-error' }, message(loadError, 'Could not load automations.')) : null,
    notice ? h('p', { role: notice.error ? 'alert' : 'status', className: notice.error ? 'dsb-auto-error' : 'dsb-engine-notice' }, notice.text) : null,
    !view && !loadError ? h('p', { role: 'status', className: 'dsb-auto-muted' }, t('Loading…')) : null,
    view?.available === false ? h('p', { className: 'dsb-auto-muted' }, t('Automation tasks are off in DSH')) : null,
    view?.available && !view.canCreate ? h('p', { className: 'dsb-auto-muted' }, t('Create a MoMo agent session first.')) : null,
    view?.available && tasks.length > 0 ? h('div', { className: 'dsb-auto-filters' },
      h('label', { className: 'dsb-auto-search' }, h(SearchIcon),
        h('input', { type: 'search', className: 'bt-input', value: query, 'aria-label': t('Search tasks'), placeholder: t('Search tasks'),
          onChange: ({ target }) => setQuery(target.value),
        })),
      select({ value: status, 'aria-label': t('Filter by status'), onChange: ({ target }) => setStatus(target.value) }, STATUSES.map(optionOf))) : null,
    view?.available && shown.length === 0 ? h('div', { className: 'dsb-auto-empty' }, h(ClockIcon),
      h('p', null, t(tasks.length === 0 ? 'No scheduled tasks yet.' : 'No tasks match your filters.'))) : null,
    shown.length > 0 ? h('ul', { className: 'dsb-auto-tasks' }, shown.map(task => h(TaskRow, { key: task.id, task, sessions, readOnly, busy: busy !== null,
      onEdit: () => setPanel({ kind: 'edit', task }), onHistory: () => setPanel({ kind: 'history', task }),
      onDelete: () => setPanel({ kind: 'delete', task }), onRun: () => { void action('run', task) },
      onPause: () => { void action('edit', task, { active: task.status === 'paused' }) },
    }))) : null,
    panel?.kind === 'edit' && !readOnly ? h(TaskEditor, { key: panel.task?.id ?? 'create', task: panel.task, sessionId: preferred, sessions,
      workspaces: view?.workspaces ?? [], call, onClose: close, onSaved: saveDone,
    }) : null,
    panel?.kind === 'history' ? h(DeliveryHistory, { key: panel.task.id, task: panel.task, call, readOnly, subscribe, onClose: close, onOpenSession }) : null,
    panel?.kind === 'delete' && !readOnly ? h(Modal, { title: 'Delete task', onClose: close, disabled: busy !== null },
      h('p', { className: 'dsb-auto-muted' }, t('Delete “{task}” and its saved delivery history?', { task: panel.task.title })),
      panel.error ? h('p', { className: 'dsb-auto-error', role: 'alert' }, message(panel.error)) : null,
      h('div', { className: 'dsb-auto-dialog-actions' }, button('Cancel', { onClick: close, disabled: busy !== null }),
        button('Delete task', { className: 'bt-soft bt-soft-sm dsb-auto-danger', disabled: busy !== null || panel.error?.code === 'bot/stale',
          onClick: () => { void action('delete', panel.task) },
        }))) : null)
}
