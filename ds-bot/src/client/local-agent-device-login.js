import { createElement as h, useEffect, useRef, useState } from 'react'
import { call } from './api.js'
import { t } from './i18n.js'

const waiting = new Set(['starting', 'waiting', 'submitting', 'signing-out', 'verifying'])
const statusText = {
  starting: 'Starting Codex sign-in…',
  waiting: 'Enter this code in your browser.',
  'signing-out': 'Signing out…',
  verifying: 'Checking the Codex account…',
  done: 'Codex signed in.',
  'signed-out': 'Codex signed out.',
  cancelled: 'Sign-in cancelled.',
  expired: 'Sign-in timed out.',
  failed: 'Could not change the Codex sign-in. Check the CLI or use the sign-in command.',
}

export function ManagedLogin({ profile, onChanged }) {
  const [status, setStatus] = useState(null)
  const [confirm, setConfirm] = useState(false)
  const [confirmStart, setConfirmStart] = useState(false)
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  const state = status?.state
  const busy = waiting.has(state)
  const changed = useRef(onChanged)
  const codeInput = useRef(null)
  const claude = profile.loginKind === 'claude'
  const grok = profile.loginKind === 'grok'
  const browser = profile.loginKind === 'browser'
  const global = grok || browser
  const params = browser ? { name: profile.name } : undefined
  const labels = browser ? {
    ...statusText,
    starting: 'Starting sign-in…',
    waiting: 'Complete sign-in in your browser.',
    verifying: 'Checking the CLI account…',
    done: 'Signed in.',
    'signed-out': 'Signed out.',
    failed: 'Could not change the CLI sign-in. Check the CLI or use the sign-in command.',
  } : claude ? {
    ...statusText,
    starting: 'Starting Claude Code sign-in…',
    waiting: status?.acceptsCode ? 'If the browser shows a code, enter it here.' : 'Complete sign-in in your browser.',
    submitting: 'Completing sign-in…',
    verifying: 'Checking the Claude Code account…',
    done: 'Claude Code signed in.',
    'signed-out': 'Claude Code signed out.',
    failed: 'Could not change the Claude Code sign-in. Check the CLI or use the sign-in command.',
  } : grok ? {
    ...statusText,
    starting: 'Starting Grok sign-in…',
    verifying: 'Checking the Grok account…',
    done: 'Grok signed in.',
    'signed-out': 'Grok signed out.',
    failed: 'Could not change the Grok sign-in. Check the CLI or use the sign-in command.',
  } : statusText
  const { route } = profile
  useEffect(() => { changed.current = onChanged }, [onChanged])

  useEffect(() => {
    if (sending || (!busy && status !== null)) return
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const result = await call('local-agent-device-login', { route, action: 'status' }, controller.signal)
        if (controller.signal.aborted) return
        setStatus(result)
        if (busy && !waiting.has(result.state)) void changed.current()
      } catch (failure) {
        if (controller.signal.aborted) return
        setError(failure.message)
        setStatus({ state: 'idle' })
      }
    }, busy ? 800 : 0)
    return () => { clearTimeout(timer); controller.abort() }
  }, [route, status, busy, sending])

  const act = async (action, data = {}) => {
    setSending(true)
    setError('')
    setConfirm(false)
    setConfirmStart(false)
    try {
      const confirmed = action === 'sign-out' || (global && action === 'start')
      setStatus(await call('local-agent-device-login', { route, action, ...data, ...(confirmed ? { confirm: true } : {}) }))
    } catch (failure) {
      setError(failure.message)
    } finally {
      setSending(false)
    }
  }

  const submitCode = event => {
    event.preventDefault()
    const input = codeInput.current
    if (!input || sending || input.value.trim() === '') return
    const code = input.value.trim()
    input.value = ''
    void act('submit-code', { code })
  }
  const button = (label, onClick) => h('button', {
    type: 'button', className: 'bt-soft bt-soft-sm', disabled: sending, onClick,
  }, t(label))
  const signedIn = profile.signedIn === true && (global || profile.authMethod === 'account')
  return h('div', { className: 'bt-set-row bt-la-row' },
    h('div', { className: 'bt-set-copy bt-la-copy' },
      h('span', null, t(browser ? '{name} account' : claude ? 'Claude Code account' : grok ? 'Grok CLI account' : 'Codex account', params)),
      labels[state] ? h('span', { className: 'bt-set-hint', role: 'status' }, t(labels[state])) : null,
      state === 'waiting' && status.code ? h('code', null, status.code) : null,
      global && (confirmStart || confirm) ? h('span', { className: 'bt-set-hint' }, t(browser
        ? 'This changes the CLI account shared with your terminal.'
        : 'This changes the Grok account shared with your terminal.')) : null,
      confirm && !global ? h('span', { className: 'bt-set-hint' }, t(claude
        ? 'Sign out of this Claude Code profile? MoMo will start new CLI threads after you sign in again.'
        : 'Sign out of this Codex profile? MoMo will start new CLI threads after you sign in again.')) : null,
      error ? h('span', { className: 'bt-set-hint bt-danger', role: 'alert' }, error) : null),
    h('div', { className: 'bt-set-control bt-la-actions' },
      state === 'waiting' && status.url
        ? h('a', { className: 'bt-soft bt-soft-sm', href: status.url, target: '_blank', rel: 'noopener noreferrer' }, t('Open sign-in page')) : null,
      state === 'waiting' && status.acceptsCode ? h('form', { className: 'bt-la-actions', onSubmit: submitCode },
        h('input', { ref: codeInput, className: 'bt-set-input', type: 'password', autoComplete: 'off',
          'aria-label': t('Authorization code'), maxLength: 2048, required: true }),
        h('button', { type: 'submit', className: 'bt-soft bt-soft-sm', disabled: sending }, t('Submit code'))) : null,
      ['waiting', 'starting', 'submitting'].includes(state) ? button('Cancel', () => void act('cancel')) : null,
      !busy && !signedIn && !confirmStart ? button(browser ? 'Sign in with browser' : claude ? 'Sign in with Claude' : grok ? 'Sign in with Grok' : 'Sign in with ChatGPT',
        () => { if (global) setConfirmStart(true); else void act('start') }) : null,
      confirmStart ? button('Cancel', () => setConfirmStart(false)) : null,
      confirmStart ? button('Confirm sign in', () => void act('start')) : null,
      !busy && signedIn && !confirm ? button('Sign out', () => setConfirm(true)) : null,
      confirm ? button('Cancel', () => setConfirm(false)) : null,
      confirm ? button('Confirm sign out', () => void act('sign-out')) : null))
}
