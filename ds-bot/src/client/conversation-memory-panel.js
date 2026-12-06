import { createElement as h, useEffect, useRef, useState } from 'react'
import { t, hostText } from './i18n.js'
import { CloseIcon, TrashIcon, PencilIcon } from './icons.js'
import { useEscape } from './overlay-hooks.js'
import { DialogSurface } from './ui/dialog.js'

const EXIT_MS = 160

export function ConversationMemoryPanel({ actions, botId, conversationId, title, readOnly, onClose }) {
  const [view, setView] = useState(null)
  const [error, setError] = useState('')
  const [text, setText] = useState('')
  const [editing, setEditing] = useState(null)
  const [removing, setRemoving] = useState(null)
  const [busy, setBusy] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const generation = useRef(0)
  const alive = useRef(true)
  const close = () => { if (!leaving) { setLeaving(true); setTimeout(onClose, EXIT_MS) } }
  useEscape(close)
  useEffect(() => {
    alive.current = true
    const mine = ++generation.current
    setView(null)
    setText('')
    setEditing(null)
    setRemoving(null)
    setError('')
    setBusy(false)
    actions.conversationMemoryView({ botId, conversationId }).then(next => {
      if (alive.current && mine === generation.current) setView(next)
    }, failure => {
      if (alive.current && mine === generation.current) setError(failure?.message ?? String(failure))
    })
    return () => { alive.current = false; generation.current += 1 }
  }, [botId, conversationId])
  const reload = async () => {
    if (busy) return
    const mine = generation.current
    setBusy(true)
    setError('')
    try {
      const next = await actions.conversationMemoryView({ botId, conversationId })
      if (!alive.current || mine !== generation.current) return
      setView(next)
      setRemoving(null)
      if (editing && !next.entries.some(entry => entry.id === editing)) setEditing(null)
    } catch (failure) {
      if (alive.current && mine === generation.current) setError(failure?.message ?? String(failure))
    } finally { if (alive.current && mine === generation.current) setBusy(false) }
  }
  const save = async event => {
    event.preventDefault()
    if (readOnly || busy || !view || !text.trim()) return
    const mine = generation.current
    setBusy(true)
    setError('')
    try {
      const next = await actions.conversationMemorySave({ botId, conversationId, text: text.trim(), ...(editing ? { id: editing } : {}), expectedRevision: view.revision })
      if (!alive.current || mine !== generation.current) return
      setView(next)
      setText('')
      setEditing(null)
    } catch (failure) {
      if (alive.current && mine === generation.current) setError(failure?.message ?? String(failure))
    } finally { if (alive.current && mine === generation.current) setBusy(false) }
  }
  const remove = async entry => {
    if (readOnly || busy) return
    if (removing !== entry.id) { setRemoving(entry.id); return }
    const mine = generation.current
    setBusy(true)
    setError('')
    try {
      const next = await actions.conversationMemoryDelete({ botId, conversationId, id: entry.id, expectedRevision: view.revision })
      if (alive.current && mine === generation.current) { setView(next); setRemoving(null) }
    } catch (failure) {
      if (alive.current && mine === generation.current) setError(failure?.message ?? String(failure))
    } finally { if (alive.current && mine === generation.current) setBusy(false) }
  }
  return h('div', { className: 'bt-mem-layer', 'data-leaving': leaving || undefined },
    h('div', { className: 'bt-scrim bt-mem-scrim', onMouseDown: close }),
    h(DialogSurface, { as: 'section', className: 'bt-mem', 'aria-label': t('Conversation notes') },
      h('div', { className: 'bt-mem-head' }, h('h2', null, t('Conversation notes')), h('span', { className: 'bt-mem-status' }, title), h('span', { className: 'bt-mem-head-gap' }),
        h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Close'), onClick: close }, h(CloseIcon))),
      h('div', { className: 'bt-mem-body' },
        h('p', { className: 'bt-note' }, t('These notes apply only to this conversation. Bot-wide memory is shared separately.')),
        error ? h('div', null, h('p', { className: 'bt-error', role: 'alert' }, hostText(error)),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => { void reload() } }, t('Reload'))) : null,
        !view ? h('p', { role: 'status' }, error ? null : t('Loading…')) : view.entries.length === 0 ? h('p', { className: 'bt-note' }, t('No conversation notes yet.'))
          : h('ul', { className: 'bt-mem-entries' }, view.entries.map(entry => h('li', { key: entry.id, className: 'bt-mem-entry' },
            h('div', { className: 'bt-mem-entry-copy' }, h('span', { className: 'bt-mem-entry-text' }, entry.text)),
            !readOnly ? h('button', { type: 'button', className: 'bt-mem-remove', 'aria-label': t('Edit'), disabled: busy, onClick: () => { setEditing(entry.id); setText(entry.text); setRemoving(null) } }, h(PencilIcon)) : null,
            !readOnly ? h('button', { type: 'button', className: 'bt-mem-remove', 'aria-label': removing === entry.id ? t('Confirm delete') : t('Delete'), disabled: busy, onClick: () => { void remove(entry) } },
              removing === entry.id ? t('Confirm delete') : h(TrashIcon)) : null)))),
      !readOnly ? h('div', { className: 'bt-mem-foot' },
        editing ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => { setEditing(null); setText('') } }, t('Cancel edit')) : null,
        h('form', { className: 'bt-mem-ask', onSubmit: event => { void save(event) } },
          h('input', { className: 'bt-mem-input', value: text, maxLength: 300, disabled: busy || !view, placeholder: t('Add a note for this conversation'), 'aria-label': t('Conversation note'), onChange: event => setText(event.target.value) }),
          h('button', { type: 'submit', className: 'bt-soft bt-soft-sm', disabled: busy || !view || !text.trim() }, t('Save')))) : null))
}
