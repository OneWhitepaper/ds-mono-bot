import { createElement as h, lazy, Suspense, useEffect, useState } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'

export function useComponents(check = false) {
  const bridge = globalThis.dsBotApp?.components
  const [items, setItems] = useState({})
  const [failure, setFailure] = useState(null)
  const [checking, setChecking] = useState(false)
  function command(id, action) {
    setFailure(null)
    if (action === 'check') setChecking(true)
    return bridge.command(id, action).catch(() => setFailure(id || 'all')).finally(() => {
      if (action === 'check') setChecking(false)
    })
  }
  useEffect(() => {
    if (!bridge) return
    let received = false
    const unsubscribe = bridge.onStatus(value => {
      received = true
      setItems(value)
    })
    bridge.command(null, 'status').then(value => { if (!received) setItems(value) }, () => setFailure('all'))
    if (check) void command(null, 'check')
    return () => { received = true; unsubscribe() }
  }, [bridge, check])
  return { items, command, checking, failure }
}

let Progress

export function DownloadProgress(props) {
  if (!props.item || props.item.state === 'idle') return null
  Progress ??= lazy(() => import('./component-progress.js').then(module => ({ default: module.DownloadProgress })))
  return h(Suspense, { fallback: t('Loading…') }, h(Progress, props))
}
