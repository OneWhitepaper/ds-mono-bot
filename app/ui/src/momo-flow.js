import { createElement as h, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { flowError } from './momo-flow-copy.js'
import { MAIN_PANEL_SLOT, slots } from './slots.js'
import { watchEmbeddedPanel } from './embedded-panel.js'
import { DownloadProgress, useComponents } from './component-status.js'

export const FLOW_ID = 'momo-flow'
export const FLOW_NAME = 'MoMo Flow'

export function useFlowPlugin(openAccount) {
  const bridge = globalThis.dsBotApp?.flow
  const [status, setStatus] = useState(null)
  const [pending, setPending] = useState(false)
  const revision = useRef(0)
  const request = useCallback(async (action, rect) => {
    const current = ++revision.current
    const management = ['install', 'uninstall', 'enable', 'disable', 'stop'].includes(action)
    if (management) setPending(true)
    try {
      const result = await bridge[action](rect)
      // A lifecycle event can arrive before an older status or placement reply.
      if (revision.current === current && action !== 'hide') {
        setStatus(previous => previous?.state === result.state && previous.error === result.error
          && previous.installed === result.installed && previous.enabled === result.enabled ? previous : result)
      }
    } catch {
      if (revision.current === current) {
        setStatus(previous => ({ ...previous, state: 'error', error: 'connection' }))
      }
    } finally {
      if (management) setPending(false)
    }
  }, [bridge])
  useEffect(() => {
    if (!bridge) return
    const unsubscribe = bridge.onStatus(next => {
      revision.current++
      setStatus(next)
    })
    void request('status')
    return () => {
      revision.current++
      unsubscribe()
    }
  }, [bridge, request])
  useEffect(() => bridge?.onOpenAccount?.(openAccount), [bridge, openAccount])

  const installed = status?.installed === true
  const enabled = status?.enabled === true
  useLayoutEffect(() => {
    if (enabled) return slots.register({ name: MAIN_PANEL_SLOT, key: FLOW_ID, pluginId: FLOW_ID }, FlowPage)
  }, [enabled])
  if (!bridge) return null
  const busy = !status || pending || status.state === 'installing'
  return { ...status, installed, enabled, busy, request }
}

export function FlowPage({ plugin, covered }) {
  const { items, command } = useComponents()
  const item = items[FLOW_ID]
  const panel = useRef(null)
  const { request, state, error } = plugin
  const failed = state === 'error'
  useLayoutEffect(() => {
    if (!covered && !failed) return watchEmbeddedPanel(panel.current, request)
  }, [covered, failed, request])
  return h('section', { className: 'dsb-flow-panel', ref: panel, 'aria-label': FLOW_NAME },
    item && item.state !== 'idle' && state !== 'running'
      ? h(DownloadProgress, { item, command, onResume: () => request('start') })
      : failed ? h('div', { className: 'bt-empty' },
      h('p', { role: 'alert' }, flowError(error)),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void request('start') }, t('Retry')))
      : state !== 'running' ? h('p', { className: 'bt-empty', role: 'status' }, t('Loading…')) : null)
}
