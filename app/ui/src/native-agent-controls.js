import { createElement as h, useEffect, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { MarkdownText } from '../../../ds-bot/src/client/dsh-primitives.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { GoalIcon, ListCheckIcon } from '../../../ds-bot/src/client/icons.js'

const EMPTY = { commands: [], goal: null, review: null }

export function useNativeAgentControls(sessionId, feed) {
  const [loaded, setLoaded] = useState(null)
  const reader = useRef(null)
  useEffect(() => {
    if (!sessionId) return undefined
    let reading
    const refresh = () => {
      reading?.abort()
      const controller = new AbortController()
      reading = controller
      void call('agent-controls-state', { sessionId }, controller.signal).then(value => {
        if (!controller.signal.aborted) setLoaded({ sessionId, value })
      }).catch(() => {})
    }
    reader.current = { sessionId, refresh }
    refresh()
    const off = feed?.on((event, data) => {
      if (event === 'hello' || (event === 'agent-controls' && data?.sessionId === sessionId)) refresh()
    })
    return () => {
      reading?.abort()
      reader.current = null
      off?.()
    }
  }, [sessionId, feed])

  const mutate = async (endpoint, payload) => {
    try {
      return await call(`agent-controls-${endpoint}`, { sessionId, ...payload })
    } finally {
      if (reader.current?.sessionId === sessionId) reader.current.refresh()
    }
  }
  return {
    ...(loaded?.sessionId === sessionId ? loaded.value : EMPTY),
    runCommand: (line, attachments) => mutate('command', { line, attachments }),
    answerReview: (id, decision, feedback) => mutate('review', { id, decision, feedback }),
  }
}

export function planModeActive(log) {
  const cut = log?.projections?.asOfSeq ?? -1
  for (let i = (log?.events?.length ?? 0) - 1; i >= 0; i -= 1) {
    const event = log.events[i]
    if (event.seq <= cut) break
    if (event.type === 'plan/mode') return event.data?.active === true
  }
  return log?.projections?.values?.plan?.active === true
}

const PHASE = { active: 'Active', paused: 'Paused', blocked: 'Blocked', complete: 'Completed' }

function PlanReview({ review, answer, disabled }) {
  const [feedback, setFeedback] = useState('')
  const label = t('Plan review')
  return h('div', { className: 'dsb-approval dsb-plan-review', role: 'region', 'aria-label': label },
    h('div', { className: 'dsb-approval-head' }, h(ListCheckIcon), h('span', { className: 'dsb-approval-title' }, label)),
    h('div', { className: 'dsb-plan-review-detail', tabIndex: 0 }, h(MarkdownText, { text: review.detail })),
    h('textarea', {
      className: 'dsb-plan-feedback', rows: 2, maxLength: 8_000, value: feedback, disabled,
      'aria-label': t('Optional feedback'), placeholder: t('Optional feedback'), onChange: event => setFeedback(event.target.value),
    }),
    h('div', { className: 'dsb-approval-foot' },
      h('button', { type: 'button', className: 'bt-q-btn', disabled, onClick: () => answer('dismiss') }, t('Dismiss')),
      h('button', { type: 'button', className: 'bt-q-btn', disabled, onClick: () => answer('revise', feedback) }, t('Keep planning')),
      h('button', { type: 'button', className: 'bt-q-submit', disabled: disabled || feedback.trim() !== '', onClick: () => answer('approve') }, t('Approve'))))
}

export function NativeAgentDock({ controls, log, readOnly, goalOnly = false }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const busyRef = useRef(false)
  const { goal, commands, runCommand, answerReview } = controls
  const review = goalOnly ? null : controls.review
  const plan = !goalOnly && planModeActive(log)
  if (!goal && !review && !plan && !error) return null

  const run = async (action) => {
    if (readOnly || busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError('')
    try {
      await action()
    } catch (failure) {
      setError(failure?.message ?? String(failure))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }
  const disabled = readOnly || busy
  const button = (label, command) => h('button', {
    type: 'button', className: 'bt-soft bt-soft-sm', disabled, onClick: () => void run(() => runCommand(command)),
  }, t(label))
  const canResume = goal && goal.roundsStarted < goal.maxGoalRounds
    && (goal.phase === 'paused' || goal.phase === 'blocked' || (goal.phase === 'active' && goal.activation === 'disarmed'))
  return h('div', { className: 'dsb-approval-dock', 'data-native-agent-controls': '' },
    goal ? h('div', { className: 'dsb-agent-mode', role: 'region', 'aria-label': t('Goal') },
      h(GoalIcon), h('span', { className: 'dsb-approval-title' }, `${t('Goal')} · ${t(PHASE[goal.phase] ?? 'Goal')}`),
      h('span', { className: 'dsb-agent-objective', title: goal.objective }, goal.objective),
      commands.includes('goal') ? h('div', { className: 'dsb-agent-mode-actions' },
        canResume ? button('Resume', '/goal resume') : goal.phase === 'active' ? button('Pause', '/goal pause') : null,
        button('Clear', '/goal clear')) : null) : null,
    plan && !review ? h('div', { className: 'dsb-agent-mode', role: 'region', 'aria-label': t('Plan mode') },
      h(ListCheckIcon), h('span', { className: 'dsb-approval-title' }, t('Plan mode')),
      commands.includes('plan') ? h('div', { className: 'dsb-agent-mode-actions' }, button('Leave plan mode', '/plan off')) : null) : null,
    review ? h(PlanReview, {
      key: review.id, review, disabled,
      answer: (decision, feedback) => void run(() => answerReview(review.id, decision, feedback)),
    }) : null,
    error ? h('div', { className: 'dsb-approval-error', role: 'alert' }, error) : null)
}
