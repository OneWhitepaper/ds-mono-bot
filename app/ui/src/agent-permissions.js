import { createElement as h, useEffect, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { ShieldIcon } from '../../../ds-bot/src/client/icons.js'
import { SelectMenu } from '../../../ds-bot/src/client/select-menu.js'
import { useEscape } from '../../../ds-bot/src/client/overlay-hooks.js'

const labels = {
  'read-only': 'Read-only',
  'workspace-write': 'Workspace access',
  'danger-full-access': 'Full access',
  auto: 'Auto review',
  custom: 'Custom permissions',
}

export function AgentPermissions({ sessionId, actions, feed, readOnly }) {
  const [state, setState] = useState(null)
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  useEscape(() => setConfirm(''), Boolean(confirm), { priority: 21 })
  useEffect(() => {
    const abort = new AbortController()
    let generation = 0
    const load = () => {
      const seq = ++generation
      void call('engine-agent-permission', { sessionId }, abort.signal).then(result => {
        if (!abort.signal.aborted && seq === generation) setState(result)
      }, () => {})
    }
    load()
    const off = feed?.on?.((event, data) => {
      if (event === 'hello' || (event === 'agent-permission' && (!data?.sessionId || data.sessionId === sessionId))) load()
    })
    return () => { abort.abort(); off?.() }
  }, [sessionId, feed])

  if (state?.available !== true) return null
  const options = state.options.map(option => ({ value: option.value,
    label: labels[option.value] ? t(labels[option.value]) : option.name,
    description: option.description ? t(option.description) : undefined,
  }))
  if (state.current && !options.some(option => option.value === state.current)) {
    options.unshift({ value: state.current, label: t('Custom permissions'), disabled: true })
  }

  async function select(preset, confirmed = false) {
    if (readOnly || busy || preset === state.current) return
    if ((preset === 'auto' || preset === 'danger-full-access') && !confirmed) { setConfirm(preset); return }
    setConfirm(''); setBusy(true)
    try {
      const result = await call('engine-agent-permission-set', { sessionId, preset, ...(preset === 'auto' ? { confirmAuto: true } : {}) })
      setState(result)
    } catch (failure) { actions.reportError?.(failure, 'agent-permission') }
    finally { setBusy(false) }
  }

  return h('div', { className: 'dsb-agent-permissions', 'data-agent-permissions': '' },
    h('span', { className: 'dsb-agent-permission-icon', 'aria-hidden': true }, h(ShieldIcon)),
    h(SelectMenu, {
      variant: 'compact', 'aria-label': t('Session permissions'),
      placeholder: t('Session permissions'), value: state.current ?? '', options,
      disabled: readOnly || busy || Boolean(confirm), onChange: value => { void select(value) },
    }),
    confirm ? h('div', { className: 'dsb-agent-permission-confirm', role: 'group', 'aria-label': t('Confirm permission change') },
      h('p', null, t(confirm === 'auto'
        ? 'Auto review gives this session full host access. A model reviews tool calls and sends denied actions to you for approval.'
        : 'Full access lets this session use files and run commands outside its workspace without asking.')),
      h('div', { className: 'dsb-agent-page-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setConfirm('') }, t('Cancel')),
        h('button', { type: 'button', className: 'bt-send bt-soft-sm', onClick: () => { void select(confirm, true) } }, t('Confirm')))) : null)
}
