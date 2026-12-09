import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { call } from './api.js'
import { hostText, t } from './i18n.js'
import { AGENT_WORK_STATUS, agentWorkForSession, agentWorkTarget, agentWorkAtTurn, pendingAgentWork } from './agent-work-model.js'
import { AgentWorkResult } from './agent-work-result.js'

const EMPTY = Object.freeze([])
const useNothing = () => undefined

export function AgentWorkCard({ work, sessionId, readOnly = false, actions, inline = false }) {
  const [latest, setLatest] = useState(null)
  const [answer, setAnswer] = useState('')
  const [verified, setVerified] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(null)
  const scope = `${sessionId}:${work.id}`
  const current = useRef(null)
  current.current = { scope, readOnly, mounted: true }
  // A fresh broadcast may revoke result access without changing the work revision.
  const value = latest?.baseWork === work && latest.value.id === work.id && latest.value.requester?.sessionId === sessionId ? latest.value : work
  const target = agentWorkTarget(value, sessionId)
  const writable = Boolean(target) && !readOnly && !busy
  useLayoutEffect(() => {
    current.current.mounted = true
    return () => {
      current.current.mounted = false
      pending.current?.abort()
      pending.current = null
    }
  }, [scope])
  useEffect(() => { setAnswer(''); setVerified(false) }, [scope, value.pendingQuestion, value.status])
  const request = async (action, extra = {}) => {
    if (!target || pending.current || !current.current.mounted || (action !== 'read' && current.current.readOnly)) return
    if (action === 'answer' && (!value.canAnswer || !answer.trim())) return
    if (action === 'cancel' && !value.canCancel) return
    if (action === 'resume' && (!value.canResume || !verified)) return
    const controller = new AbortController()
    pending.current = controller
    setBusy(true)
    setError('')
    try {
      const next = await call(`agent-work-${action}`, { ...target, ...extra }, controller.signal)
      if (controller.signal.aborted || current.current.scope !== scope || !current.current.mounted) return
      if (!agentWorkTarget(next, sessionId) || next.id !== value.id) throw new Error(t('Agent work is no longer available.'))
      setLatest({ baseWork: work, value: next })
      if (action === 'answer') setAnswer('')
      if (action === 'resume') setVerified(false)
    } catch (failure) {
      if (!controller.signal.aborted && current.current.scope === scope && current.current.mounted) setError(hostText(failure?.message ?? 'Request failed'))
    } finally {
      if (pending.current === controller) {
        pending.current = null
        if (current.current.scope === scope && current.current.mounted) setBusy(false)
      }
    }
  }
  if (!target) return null
  const openBot = () => {
    actions.setSurface?.('bot')
    actions.openSession(value.targetBotId)
  }
  const body = h('div', { className: 'bt-agent-work-body' },
    h('p', { className: 'bt-agent-work-origin' }, t('Delegated by {name}', { name: value.requester.displayName || t('Agent session') }), ' · ', t('Assigned to {name}', { name: value.targetName || 'Bot' })),
    value.goal ? h('p', { className: 'bt-agent-work-content' }, value.goal) : null,
    value.pendingQuestion ? h('p', { className: 'bt-agent-work-content', role: 'status' }, value.pendingQuestion) : null,
    value.reason ? h('p', { className: 'bt-agent-work-note' }, value.reason) : null,
    h(AgentWorkResult, { key: `${scope}:${value.revision}`, work: value, sessionId }),
    value.receiptDelivery?.status ? h('p', { className: 'bt-agent-work-note' }, t(value.receiptDelivery.status === 'delivered'
      ? 'Reply delivered to the original conversation.' : value.receiptDelivery.status === 'pending'
        ? 'The reply is waiting for delivery.' : 'The reply could not reach the original conversation.')) : null,
    value.canAnswer ? h('form', { className: 'bt-agent-work-answer', onSubmit: event => { event.preventDefault(); if (writable) void request('answer', { answer: answer.trim() }) } },
      h('label', null, t('Reply to teammate'), h('textarea', { value: answer, disabled: !writable, onChange: event => setAnswer(event.target.value), rows: 2 })),
      h('button', { type: 'submit', disabled: !writable || !answer.trim() }, t('Answer teammate'))) : null,
    value.canResume ? h('label', { className: 'bt-agent-work-verify' },
      h('input', { type: 'checkbox', checked: verified, disabled: !writable, onChange: event => setVerified(event.target.checked) }), t('I checked what completed before continuing.')) : null,
    h('div', { className: 'bt-agent-work-actions' },
      value.canResume ? h('button', { type: 'button', disabled: !writable || !verified, onClick: () => { void request('resume', { verified: true }) } }, t('Verify and continue')) : null,
      value.canCancel ? h('button', { type: 'button', className: 'bt-agent-work-danger', disabled: !writable, onClick: () => { void request('cancel') } }, t('Cancel delegated work')) : null,
      h('button', { type: 'button', disabled: busy, onClick: () => { void request('read') } }, t('Refresh work status')),
      value.targetBotId && actions?.openSession ? h('button', { type: 'button', onClick: openBot }, t('Open Bot')) : null,
      inline && actions?.openSession ? h('button', { type: 'button', onClick: () => actions.openSession(sessionId) }, t('Open Agent conversation')) : null),
    error ? h('p', { className: 'bt-agent-work-error', role: 'alert' }, error) : null)
  const heading = h('span', { className: 'bt-agent-work-heading' },
    h('strong', null, value.workRef ? `#${value.workRef}` : t('Team work')), ' · ', value.targetName || 'Bot',
    h('span', { className: 'bt-agent-work-status', role: 'status' }, t(value.canAnswer ? 'Waiting for your answer' : AGENT_WORK_STATUS[value.status] ?? 'Waiting for teammate')))
  return inline ? h('section', { className: 'bt-agent-work', 'aria-busy': busy, 'data-agent-work': value.id }, heading, body)
    : h('details', { className: 'bt-agent-work', 'aria-busy': busy, 'data-agent-work': value.id }, h('summary', null, heading), body)
}

export function AgentWorkTurnTail({ sessionId, turn, useRoster, useWork, useTurnTools = useNothing, actions }) {
  const roster = useRoster(value => value)
  const items = (useWork ?? useNothing)(value => value.agentDelegations ?? EMPTY) ?? EMPTY
  const tools = useTurnTools(String(turn?.turn))
  if (turn?.status !== 'closed') return null
  const roots = tools?.map(value => value.root) ?? turn.agentWorkTools ?? turn.workflowTools
  const own = agentWorkForSession(items, sessionId).filter(work => !pendingAgentWork(work) && agentWorkAtTurn(work, turn.turn, roots))
  if (!own.length) return null
  return h('section', { className: 'bt-agent-work-tail', 'aria-label': t('Team work'), 'data-agent-work-turn': turn.turn },
    own.map(work => h(AgentWorkCard, { key: `${sessionId}:${work.id}`, work, sessionId, readOnly: Boolean(roster.readOnly), actions })))
}

export function AgentWorkDock({ sessionId, useRoster, useWork, actions, showHistory = true }) {
  const roster = useRoster(value => value)
  const items = (useWork ?? useNothing)(value => value.agentDelegations ?? EMPTY) ?? EMPTY
  const [historySession, setHistorySession] = useState(null)
  useLayoutEffect(() => { setHistorySession(null) }, [sessionId])
  const own = agentWorkForSession(items, sessionId)
  const pending = own.filter(pendingAgentWork)
  const history = showHistory ? own.filter(work => !pendingAgentWork(work)) : EMPTY
  if (!pending.length && !history.length) return null
  const open = historySession === sessionId
  const cards = values => values.map(work => h(AgentWorkCard, { key: `${sessionId}:${work.id}`, work, sessionId, readOnly: Boolean(roster.readOnly), actions }))
  return h('section', { className: 'bt-agent-work-dock', 'aria-label': t('Team work') },
    cards(pending),
    history.length ? h('details', { key: sessionId, className: 'bt-agent-work-history', open, onToggle: event => setHistorySession(event.currentTarget.open ? sessionId : null) },
      h('summary', null, t('Team work history'), ` (${history.length})`),
      open ? h('div', { className: 'bt-agent-work-history-list' }, cards(history)) : null) : null)
}

export const AGENT_WORK_CSS = `
.bt-agent-work-dock,.bt-agent-work-tail{display:flex;flex-direction:column;gap:8px;min-width:0;margin:8px 0}
.bt-agent-work-history{min-width:0;color:var(--bt-ink-2,var(--dsw-alias-label-secondary,CanvasText));font:12px/18px var(--bt-font,var(--dsw-font-family,system-ui))}
.bt-agent-work-history>summary{cursor:pointer;min-height:28px;align-content:center}
.bt-agent-work-history>summary:focus-visible{outline:2px solid var(--bt-accent,var(--dsw-alias-brand-primary,Highlight));outline-offset:2px}
.bt-agent-work-history-list{display:flex;flex-direction:column;gap:8px;max-height:320px;overflow:auto;overscroll-behavior:contain;padding:4px;min-width:0}
.bt-agent-work{--agent-work-line:var(--bt-line,var(--dsw-alias-border-l2,GrayText));--agent-work-card:var(--bt-card,var(--dsw-alias-bg-layer-1,Canvas));--agent-work-ink:var(--bt-ink,var(--dsw-alias-label-primary,CanvasText));--agent-work-muted:var(--bt-ink-2,var(--dsw-alias-label-secondary,CanvasText));--agent-work-font:var(--bt-font,var(--dsw-font-family,system-ui));--agent-work-hover:var(--bt-hover,var(--dsw-alias-bg-layer-2,Canvas));--agent-work-active:var(--bt-active,var(--dsw-alias-bg-layer-3,Canvas));--agent-work-accent:var(--bt-accent,var(--dsw-alias-brand-primary,Highlight));--agent-work-danger:var(--bt-danger,var(--dsw-alias-state-error-primary,CanvasText));box-sizing:border-box;min-width:0;max-width:100%;padding:10px 12px;border:1px solid var(--agent-work-line);border-radius:12px;background:var(--agent-work-card);color:var(--agent-work-ink);font:13px/18px var(--agent-work-font);overflow-wrap:anywhere}
.bt-agent-work>summary{cursor:pointer;min-height:28px}
.bt-agent-work-heading{display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px;max-width:100%}
.bt-agent-work-heading strong{font-weight:600}
.bt-agent-work-status{font-size:12px;color:var(--agent-work-muted)}
.bt-agent-work-body{display:flex;flex-direction:column;gap:10px;min-width:0;padding-top:10px}
.bt-agent-work-body p{margin:0}
.bt-agent-work-origin,.bt-agent-work-note{font-size:12px;color:var(--agent-work-muted)}
.bt-agent-work-content{white-space:pre-wrap;max-height:240px;overflow:auto}
.bt-agent-work-result,.bt-agent-work-result-reader{display:flex;flex-direction:column;gap:8px;min-width:0}
.bt-agent-work-result-reader>summary{cursor:pointer;min-height:28px;font-weight:500}
.bt-agent-work-actions{display:flex;flex-wrap:wrap;gap:8px}
.bt-agent-work button{box-sizing:border-box;min-width:28px;min-height:28px;padding:4px 8px;border:1px solid var(--agent-work-line);border-radius:8px;background:var(--agent-work-hover);color:var(--agent-work-ink);font:500 12px/18px var(--agent-work-font);cursor:pointer;overflow-wrap:anywhere}
.bt-agent-work button:disabled{opacity:.5;cursor:default}
.bt-agent-work button:not(:disabled):hover{background:var(--agent-work-active)}
.bt-agent-work button:focus-visible,.bt-agent-work textarea:focus-visible,.bt-agent-work summary:focus-visible{outline:2px solid var(--agent-work-accent);outline-offset:2px}
.bt-agent-work .bt-agent-work-danger,.bt-agent-work-error{color:var(--agent-work-danger)}
.bt-agent-work-answer{display:flex;flex-direction:column;align-items:flex-start;gap:8px;min-width:0;margin:0}
.bt-agent-work-answer label{display:flex;flex-direction:column;gap:6px;width:100%;font-size:12px;color:var(--agent-work-muted)}
.bt-agent-work textarea{box-sizing:border-box;width:100%;min-height:56px;resize:vertical;border:1px solid var(--agent-work-line);border-radius:8px;padding:8px;background:var(--bt-main,var(--dsw-alias-bg-base,Canvas));color:var(--agent-work-ink);font:13px/18px var(--agent-work-font)}
.bt-agent-work-verify{display:flex;align-items:center;gap:8px;font-size:12px;min-height:28px}
.bt-agent-work-verify input{flex:none;accent-color:var(--agent-work-accent)}
`
