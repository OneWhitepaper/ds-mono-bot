// Focus and textarea row sizing adapted from OpenMausBot's BubbleEditor (Apache 2.0).
// Copyright 2026 Milind Soni and OpenMausBot contributors. See NOTICE.
import { createElement as h, Fragment, useLayoutEffect, useRef, useState } from 'react'
import { isImeComposing, sendsOnEnter, submitModeForKey } from '../../../ds-bot/src/client/enter-key.js'
import { DotsIcon, PencilIcon } from '../../../ds-bot/src/client/icons.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { ESCAPE_PRIORITY, useEscape } from '../../../ds-bot/src/client/overlay-hooks.js'
import { PopoverMenu, useAnchoredMenu } from '../../../ds-bot/src/client/ui/popover.js'

export function EditMessageMenu({ onEdit, trigger, hidden }) {
  const { isOpen, shownPlace, leaving, button, menu, open, close } = useAnchoredMenu(224, 'left')
  const label = t('Message actions')
  useLayoutEffect(() => {
    if (isOpen) menu.current?.querySelector('[role="menuitem"]')?.focus()
  }, [isOpen, menu])
  return h(Fragment, null,
    h('button', {
      ref: element => { button.current = element; trigger.current = element },
      type: 'button',
      className: 'dsb-dsh-act-btn',
      title: label,
      'aria-label': label,
      'aria-haspopup': 'menu',
      'aria-expanded': isOpen,
      hidden,
      onClick: () => { (isOpen ? close : open)() },
    }, h(DotsIcon)),
    h(PopoverMenu, { menuRef: menu, place: shownPlace, leaving, label },
      h('button', {
        type: 'button', role: 'menuitem', onClick: () => {
          if (leaving) return
          close()
          onEdit()
        },
      }, h(PencilIcon), h('span', { className: 'bt-menu-label' }, t('Edit message')))))
}

export function AgentMessageEditor({ initial, prefs, blocked, onSubmit, onCancel }) {
  const [draft, setDraft] = useState(initial)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const field = useRef(null)
  const inFlight = useRef(false)
  const lastRequest = useRef(null)
  const text = draft.trim()
  const canSend = text !== '' && !blocked

  useLayoutEffect(() => {
    const el = field.current
    if (!el) return
    el.focus({ preventScroll: true })
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])

  const submit = async () => {
    if (!canSend || inFlight.current) return
    inFlight.current = true
    setSending(true)
    setError('')
    try {
      // An uncertain response can be retried without starting another edit.
      if (lastRequest.current?.text !== text) lastRequest.current = { text, requestId: globalThis.crypto.randomUUID() }
      await onSubmit(lastRequest.current)
    } catch (failure) {
      setError(hostText(failure?.message ?? String(failure)))
    } finally {
      inFlight.current = false
      setSending(false)
    }
  }

  const cancel = () => {
    if (!inFlight.current) onCancel()
  }
  useEscape(cancel, true, { priority: ESCAPE_PRIORITY.INLINE_ACTION })

  return h('form', {
    className: 'dsb-dsh-user-bubble dsb-agent-message-editor',
    onSubmit: event => { event.preventDefault(); void submit() },
    'aria-busy': sending || undefined,
  },
  h('textarea', {
    ref: field,
    dir: 'auto',
    rows: Math.min(10, Math.max(2, draft.split('\n').length)),
    'aria-label': t('Edit message'),
    value: draft,
    readOnly: sending,
    onChange: event => { setDraft(event.target.value); setError('') },
    onKeyDown: event => {
      if (isImeComposing(event) || event.defaultPrevented) return
      if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.getModifierState?.('AltGraph')) return
      const mode = submitModeForKey({
        running: false,
        enterToSend: sendsOnEnter(prefs),
        plainEnter: !event.metaKey && !event.ctrlKey,
        modEnter: Boolean(event.metaKey || event.ctrlKey),
      })
      if (mode !== null) {
        event.preventDefault()
        event.stopPropagation()
        if (!event.repeat) void submit()
      }
    },
  }),
  error ? h('p', { className: 'dsb-agent-message-edit-error', role: 'alert' }, error) : null,
  h('div', { className: 'dsb-agent-message-edit-actions' },
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: cancel, disabled: sending }, t('Cancel')),
    h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: sending || !canSend }, t(sending ? 'Sending…' : 'Send'))))
}
