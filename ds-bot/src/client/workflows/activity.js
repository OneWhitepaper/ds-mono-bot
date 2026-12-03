import { createElement as h, useEffect, useState } from 'react'
import { call } from '../api.js'
import { hostText } from '../i18n.js'
import { WorkflowRun } from './run.js'
import { WorkflowUndo } from './undo.js'
import { workflowTarget, RUN_STATUS } from './model.js'
import { subscribe } from './state.js'
import { useLocalText } from './copy.js'
import { useTurnFacts } from '../turn-facts.js'
import { workflowsEnabled } from '../../shared/workflows/feature.js'

export function WorkflowActivityDock({ sessionId, useRoster, actions }) {
  const roster = useRoster(value => value)
  const enabled = workflowsEnabled(roster.prefs)
  const active = enabled && typeof actions?.turnFacts === 'function' && typeof actions?.watchTurns === 'function'
  const facts = useTurnFacts(sessionId, actions, active)
  if (!active || facts.openTurn === undefined) return null
  return h(WorkflowActivity, { sessionId, turn: facts.openTurn, roster, busy: true })
}

export function WorkflowActivity({ sessionId, turn, roster, busy = false }) {
  const text = useLocalText()
  const [state, setState] = useState({ sessionId, runs: [], changes: [] })
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const target = workflowTarget(roster, sessionId)
  const runs = state.sessionId === sessionId ? state.runs : []
  const changes = state.sessionId === sessionId ? state.changes : []
  useEffect(() => subscribe(() => setRefresh(value => value + 1)), [])
  useEffect(() => {
    if (!sessionId || !workflowTarget({ ...roster, readOnly: false }, sessionId).allowed) return undefined
    const controller = new AbortController()
    let timer
    const poll = async () => {
      try {
        const value = await call('workflow-runs', { sessionId }, controller.signal)
        if (controller.signal.aborted) return
        const next = { sessionId, runs: value.runs ?? [], changes: value.changes ?? [] }
        setState(next)
        setError('')
        if (busy || next.runs.some(run => ['running', 'waiting'].includes(run.status))) timer = setTimeout(poll, 1800)
      } catch (failure) {
        if (!controller.signal.aborted && failure?.name !== 'AbortError') setError(hostText(failure.message))
      }
    }
    void poll()
    return () => { clearTimeout(timer); controller.abort() }
  }, [sessionId, turn, busy, refresh, roster.ready, roster.prefs?.workflows])
  if (!workflowTarget({ ...roster, readOnly: false }, sessionId).allowed || (!runs.length && !changes.length)) return null
  const update = next => setState(previous => previous.sessionId !== sessionId ? previous : { ...previous, runs: previous.runs.map(run => run.id === next.id ? next : run) })
  return h('section', { className: 'bt-workflow-activity', 'aria-label': text('Workflow activity') },
    changes.slice(0, 3).map(change => h('details', { key: `edit:${change.id}:${change.revision ?? change.at}`, className: 'bt-set-card bt-workflow-chat-card', 'data-workflow-chat-card': 'edit' },
      h('summary', null, text('Workflow updated'), ' · ', change.title),
      h(WorkflowUndo, { sessionId, undo: change.undo, readOnly: !target.allowed, onUndone: () => setRefresh(value => value + 1) }))),
    runs.slice(0, 3).map(run => h('details', { key: run.id, className: 'bt-set-card bt-workflow-chat-card', 'data-workflow-chat-card': 'run' },
      h('summary', null, run.title, ' · ', text(RUN_STATUS[run.status] ?? run.status)),
      h(WorkflowRun, { run, turn, readOnly: !target.allowed, onChange: update, onWorkflowChanged: () => setRefresh(value => value + 1) }))),
    error ? h('p', { className: 'bt-error', role: 'alert' }, error) : null)
}
