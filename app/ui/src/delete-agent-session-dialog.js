import { createElement as h, useRef, useState } from 'react'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { Dialog } from '../../../ds-bot/src/client/ui/dialog.js'

export function DeleteAgentSessionDialog({ sessionTitle, side = false, readOnly = false, close, remove }) {
  const cancel = useRef(null)
  const active = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const title = t(side ? 'Permanently delete side conversation?' : 'Permanently delete session?')
  const act = async () => {
    if (active.current || readOnly) return
    active.current = true
    setBusy(true)
    setError('')
    try {
      await remove()
      close()
    } catch (failure) {
      setError(hostText(failure?.message ?? String(failure)))
    } finally {
      active.current = false
      setBusy(false)
    }
  }
  return h(Dialog, {
    variant: 'confirm', portal: true, title, label: title, initialFocusRef: cancel, busy,
    onClose: () => { if (!active.current) close() },
    footer: [
      h('button', { key: 'cancel', ref: cancel, type: 'button', className: 'bt-soft', disabled: busy, onClick: close }, t('Cancel')),
      h('button', { key: 'delete', type: 'button', className: 'bt-soft bt-danger', disabled: busy || readOnly, onClick: () => { void act() } }, t('Delete permanently')),
    ],
  },
  sessionTitle ? h('strong', null, sessionTitle) : null,
  h('p', null, t(side
    ? 'This permanently removes this side conversation and its subagents.'
    : 'This permanently removes the session, its edit history, side conversations, and subagents.')),
  error ? h('p', { className: 'bt-danger', role: 'alert' }, error) : null)
}
