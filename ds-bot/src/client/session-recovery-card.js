import { createElement as h, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { isCorruptSessionError } from '../shared/session-corruption.js'
import { call } from './api.js'
import { writeClipboard } from './dsh-primitives.js'
import { t } from './i18n.js'
import { OpeningCover } from './opening.js'
import { ActionCard } from './ui/card.js'

const noSubscription = () => () => {}

export const SESSION_RECOVERY_CSS = `
.bt-recovery-steps{display:grid;gap:8px;padding:8px 16px;color:var(--bt-ink-2);font-size:13px}
.bt-recovery-steps>summary{cursor:pointer}
.bt-recovery-steps>p{margin:4px 0}
.bt-recovery-command{margin:2px 0 8px}
.bt-recovery-command>pre{margin:0 0 4px;padding:8px;border-radius:6px;background:var(--bt-hover);white-space:pre-wrap;overflow-wrap:anywhere;user-select:text}
`

export function useSessionRecovery(sessionId, enabled) {
  const [result, setResult] = useState(null)
  useEffect(() => {
    if (!enabled || !sessionId) return undefined
    const controller = new AbortController()
    void call('session-recovery', { sessionId }, controller.signal).then(
      response => { if (!controller.signal.aborted) setResult({ sessionId, record: response?.record }) },
      () => { if (!controller.signal.aborted) setResult({ sessionId }) },
    )
    return () => {
      controller.abort()
      setResult(current => current?.sessionId === sessionId ? null : current)
    }
  }, [sessionId, enabled])
  return enabled && result?.sessionId === sessionId ? result.record : undefined
}

function Command({ label, text }) {
  const [copied, setCopied] = useState(false)
  if (!text) return null
  return h('div', { className: 'bt-recovery-command' },
    h('pre', null, h('code', null, text)),
    h('button', {
      type: 'button',
      className: 'bt-soft bt-soft-sm',
      onClick: async () => {
        try { setCopied(await writeClipboard(text)) } catch { setCopied(false) }
      },
    }, copied ? t('Copied') : label))
}

export function SessionRecoveryCard({ sessionId, record, botId, actions, onRetry }) {
  const [starting, setStarting] = useState(false)
  const inFlight = useRef(false)
  const newChat = botId && typeof actions?.recoverCorruptConversation === 'function'
    ? async () => {
        if (inFlight.current) return
        inFlight.current = true
        setStarting(true)
        try { await actions.recoverCorruptConversation(botId, sessionId) } finally {
          inFlight.current = false
          setStarting(false)
        }
      }
    : undefined
  return h(ActionCard, {
    role: 'alert',
    dotTone: 'danger',
    title: t('Couldn’t load this conversation'),
    detail: t('The saved conversation log could not be read. The original history is preserved.'),
    dataAttrs: { 'data-session-recovery': '', 'data-repairable': record?.repairable === true },
    buttons: [
      onRetry ? { key: 'retry', label: t('Retry'), onClick: onRetry } : null,
      newChat ? { key: 'new', label: t('Start a new chat'), variant: 'primary', disabled: starting, onClick: newChat } : null,
    ],
  }, record?.checkCommand ? h('details', { className: 'bt-recovery-steps' },
    h('summary', null, t('Offline recovery')),
    h('p', null, t('Quit the app that owns this conversation, then run the commands in {shell} with the MoMo CLI installed.', { shell: t(record.shell) })),
    record?.violationSummary && record.violationSummary !== 'none'
      ? h('p', null, t('Log diagnostics: {summary}', { summary: record.violationSummary }))
      : null,
    h(Command, { label: t('Copy check command'), text: record.checkCommand }),
    record.recoveryCommand ? h('p', null, t('The repair command creates a separate copy.')) : null,
    h(Command, { label: t('Copy repair command'), text: record.recoveryCommand }),
  ) : null)
}

export function SessionRecoveryDock({ sessionId, session, hooks, actions }) {
  const subscribe = useCallback(listener => session?.subscribe(listener) ?? noSubscription(), [session])
  const getCorruption = useCallback(() => {
    const state = session?.getSnapshot()
    return isCorruptSessionError(state?.openError) || isCorruptSessionError(state?.promptError?.error)
  }, [session])
  const corrupt = useSyncExternalStore(subscribe, getCorruption)
  const roster = useSyncExternalStore(hooks.roster.subscribe, hooks.roster.getSnapshot)
  const record = useSessionRecovery(sessionId, corrupt)
  return corrupt ? h(SessionRecoveryCard, {
    key: sessionId, sessionId, record, botId: roster.readOnly ? undefined : roster.byId?.[sessionId]?.id, actions,
  }) : null
}

export function RecoveryOpeningCover({ model, column, actions }) {
  const sessionId = model?.target
  const recovery = useSessionRecovery(sessionId, model?.failed === true)
  const recoveryCard = recovery ? h(SessionRecoveryCard, {
    key: sessionId, sessionId, record: recovery, botId: model.bot?.id, actions,
    onRetry: () => actions.retryOpening(sessionId),
  }) : null
  return h(OpeningCover, { model, column, actions, recoveryCard })
}
