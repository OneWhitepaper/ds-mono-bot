import { createElement as h, useCallback, useLayoutEffect, useRef, useState } from 'react'
import { text } from './sayhand-text.js'
import { watchEmbeddedPanel } from './embedded-panel.js'
import { DownloadProgress, useComponents } from './component-status.js'

export const SAYHAND_ID = 'sayhand'
export const SAYHAND_NAME = 'MoMo Go'

export function SayHandIcon({ size = 20 }) {
  return h('img', { src: new URL('./sayhand-icon.png', import.meta.url).href, width: size, height: size, alt: '' })
}

const errors = {
  busy: 'Quit the other copy of MoMo Go or SayHand in the Windows tray, then retry.',
  runtime: 'Could not prepare MoMo Go. Check your connection and retry.',
  startup: 'Could not start MoMo Go.',
  exited: 'MoMo Go stopped unexpectedly.',
  webview: 'Could not open settings. Check that Microsoft Edge WebView2 is installed.',
  connection: 'Could not connect to MoMo Go.',
}

export function SayHandPage({ covered }) {
  const { items, command } = useComponents()
  const item = items['momo-go']
  const bridge = globalThis.dsBotApp?.sayHand
  const [status, setStatus] = useState({ state: bridge ? 'loading' : 'unsupported' })
  const viewport = useRef(null)
  const slot = useRef(null)
  const { state, settings, error } = status
  const preparing = item && item.state !== 'idle' && state !== 'running'
  const expanded = !preparing && (settings === 'opening' || settings === 'embedded')
  const request = useCallback(async (action, box) => {
    try {
      const next = await bridge[action](box)
      if (action === 'start' || action === 'stop') setStatus(next)
    } catch {
      setStatus({ state: 'error', error: 'connection' })
    }
  }, [bridge])

  useLayoutEffect(() => {
    if (!bridge) return
    let active = true
    let entering = true
    const receive = next => {
      if (!active) return
      // Wait for any previous launch cancellation. A later tray exit should
      // leave SayHand stopped until the user deliberately starts it again.
      if (entering && next.state !== 'stopping') {
        entering = false
        if (next.state === 'stopped' || next.state === 'running' || next.state === 'starting') {
          void request('start')
          return
        }
      }
      setStatus(next)
    }
    const unsubscribe = bridge.onStatus(receive)
    bridge.status().then(next => { if (entering) receive(next) },
      () => receive({ state: 'error', error: 'connection' }))
    return () => {
      active = false
      unsubscribe()
      void request('dismiss')
    }
  }, [bridge, request])

  useLayoutEffect(() => {
    if (!expanded || covered) return
    const port = viewport.current
    const adjust = () => {
      // WebView2 follows Windows DPI independently of Electron's page zoom.
      port.style.setProperty('--dsb-sayhand-zoom', bridge.zoom())
    }
    adjust()
    window.addEventListener('resize', adjust)
    const stop = watchEmbeddedPanel(slot.current, request, port)
    return () => {
      window.removeEventListener('resize', adjust)
      stop()
    }
  }, [bridge, expanded, covered, request])

  function content() {
    if (preparing) {
      return h(DownloadProgress, { item, command, onResume: () => request('start') })
    }
    if (expanded) {
      return h('div', { className: 'dsb-sayhand-native', ref: slot },
        settings === 'opening' && h('p', { role: 'status' }, text('Starting MoMo Go…')))
    }
    if (state === 'unsupported') {
      return h('p', { role: 'status' }, text('Requires the Windows x64 desktop app, Windows 10 version 2004 or later and WebView2.'))
    }
    if (state === 'loading' || state === 'stopping') {
      return h('p', { role: 'status' }, text(state === 'loading' ? 'Starting MoMo Go…' : 'Quitting MoMo Go…'))
    }
    const running = state === 'running'
    const open = error ? 'Retry' : running ? 'Open settings' : 'Start MoMo Go'
    return h('div', { className: 'dsb-sayhand-actions' },
      error && h('p', { role: 'alert' }, text(errors[error] ?? errors.connection)),
      settings === 'external' && h('p', { role: 'status' }, text('Settings opened in a separate window.')),
      h('button', { type: 'button', className: 'bt-send', onClick: () => request('start') }, text(open)),
      running && h('button', { type: 'button', className: 'bt-soft', onClick: () => request('stop') }, text('Quit MoMo Go')))
  }

  return h('section', { className: 'dsb-sayhand-panel', 'aria-label': SAYHAND_NAME },
    h('div', { className: 'dsb-sayhand-scroll', ref: viewport }, content()))
}
