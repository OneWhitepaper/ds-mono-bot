import { createElement as h, useState } from 'react'
import { useWorkflowRequest } from './request.js'
import { useLocalText } from './copy.js'

const EVENT_NAMES = {
  intent: 'Action requested',
  result: 'Action result',
  waiting: 'Action waiting',
  retry: 'Retry approved',
  'tool-call': 'Tool call recorded',
  'cancellation-verified': 'Stopped tasks verified',
}

export function RunEvents({ run }) {
  const text = useLocalText()
  const [page, setPage] = useState({ events: [], loaded: false })
  const request = useWorkflowRequest(`${run.sessionId}:${run.id}:events`, true)
  const load = (more = false) => request.run('run-events', {
    sessionId: run.sessionId, runId: run.id, limit: 40,
    ...(more ? { cursor: page.nextCursor } : {}),
  }, result => setPage(current => ({
    events: more ? [...current.events, ...(result.events ?? [])] : result.events ?? [],
    loaded: true, nextCursor: result.nextCursor, deferred: result.deferred === true,
  })), { write: false })
  const toggle = event => {
    if (event.currentTarget.open && !page.loaded && !request.busy) void load()
  }
  const more = page.nextCursor !== undefined
  return h('details', { className: 'bt-workflow-draft-detail', onToggle: toggle, 'aria-label': text('Execution details') },
    h('summary', null, text('Execution details')),
    page.events.map(event => h('details', { key: event.sequence, 'data-workflow-event': event.sequence },
      h('summary', null, `${event.sequence} · ${text(EVENT_NAMES[event.event] ?? event.event)}${event.step || event.slot ? ` · ${event.step ?? event.slot}` : ''}`),
      h('pre', { className: 'bt-workflow-output', tabIndex: 0 }, JSON.stringify(event, null, 2)))),
    request.busy ? h('p', { className: 'bt-set-hint', role: 'status' }, text('Loading execution details…')) : null,
    page.deferred ? h('p', { className: 'bt-set-hint' }, text('Execution details will be available when the current action settles.')) : null,
    page.loaded && !page.events.length && !page.deferred ? h('p', { className: 'bt-set-hint' }, text('No execution details recorded.')) : null,
    request.error ? h('p', { className: 'bt-error', role: 'alert' }, request.error) : null,
    more || page.deferred || request.error ? h('button', {
      type: 'button', className: 'bt-soft bt-soft-sm', disabled: request.busy,
      onClick: () => { void load(more) },
    }, text(more ? 'Load more events' : page.deferred ? 'Refresh execution details' : 'Retry')) : null)
}
