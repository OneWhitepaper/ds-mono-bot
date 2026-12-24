import { createElement as h, useEffect, useRef, useState } from 'react'
import { call } from './api.js'
import { t } from './i18n.js'

const waiting = new Set(['starting', 'waiting', 'signing-out', 'verifying'])
const loginUrl = 'https://auth.openai.com/codex/device'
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

export function CodexDeviceLogin({ profile, onChanged }) {
  const [status, setStatus] = useState(null)
  const [confirm, setConfirm] = useState(false)
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  const state = status?.state
  const busy = waiting.has(state)
  const changed = useRef(onChanged)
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

  const act = async action => {
    setSending(true)
    setError('')
    setConfirm(false)
    try {
      setStatus(await call('local-agent-device-login', { route, action, ...(action === 'sign-out' ? { confirm: true } : {}) }))
    } catch (failure) {
      setError(failure.message)
    } finally {
      setSending(false)
    }
  }

  const button = (label, onClick) => h('button', {
    type: 'button', className: 'bt-soft bt-soft-sm', disabled: sending, onClick,
  }, t(label))
  const signedIn = profile.signedIn === true && profile.authMethod === 'account'
  return h('div', { className: 'bt-set-row bt-la-row' },
    h('div', { className: 'bt-set-copy bt-la-copy' },
      h('span', null, t('Codex account')),
      statusText[state] ? h('span', { className: 'bt-set-hint', role: 'status' }, t(statusText[state])) : null,
      state === 'waiting' ? h('code', null, status.code) : null,
      confirm ? h('span', { className: 'bt-set-hint' }, t('Sign out of this Codex profile? MoMo will start new CLI threads after you sign in again.')) : null,
      error ? h('span', { className: 'bt-set-hint bt-danger', role: 'alert' }, error) : null),
    h('div', { className: 'bt-set-control bt-la-actions' },
      state === 'waiting' && status.url === loginUrl
        ? h('a', { className: 'bt-soft bt-soft-sm', href: status.url, target: '_blank', rel: 'noopener noreferrer' }, t('Open sign-in page')) : null,
      state === 'waiting' || state === 'starting' ? button('Cancel', () => void act('cancel')) : null,
      !busy && !signedIn ? button('Sign in with ChatGPT', () => void act('start')) : null,
      !busy && signedIn && !confirm ? button('Sign out', () => setConfirm(true)) : null,
      confirm ? button('Cancel', () => setConfirm(false)) : null,
      confirm ? button('Confirm sign out', () => void act('sign-out')) : null))
}
