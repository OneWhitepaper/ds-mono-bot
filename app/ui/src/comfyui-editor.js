import { createElement as h, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { rectsOverlap } from '../../../ds-bot/src/client/browser-overlap.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { EmptyState, StatusAlert } from '../../../ds-bot/src/client/ui/controls.js'
import { comfyErrorText, comfyRequest } from './comfyui-api.js'
import { ComfyAgentPanel } from './comfyui-agent-panel.js'
import { ComfyButton } from './comfyui-card.js'
import { comfyText as text } from './comfyui-copy.js'

const COVER_SELECTOR = '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],.bt-panel,.bt-toast,.dsb-drawer-scrim'

const sameBounds = (a, b) => a !== null && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
const THEME_STYLE = 'style[data-ds-bot="theme"]'
const COLOR_TOKENS = {
  main: '--bt-main', sidebar: '--bt-sidebar', card: '--bt-card', ink: '--bt-ink',
  muted: '--bt-ink-2', line: '--bt-line-2', accent: '--bt-accent', accentInk: '--bt-accent-ink',
  header: '--dsb-comfy-header', headerLine: '--bt-line', headerHover: '--bt-hover', headerActive: '--bt-active',
}
function readAppearance(area) {
  const probe = document.createElement('span')
  probe.hidden = true
  probe.style.borderRadius = 'var(--dsb-nav-radius)'
  area.append(probe)
  const style = getComputedStyle(probe)
  // Resolve color functions in the host document before sending concrete colors across IPC.
  const colors = Object.fromEntries(Object.entries(COLOR_TOKENS).map(([key, token]) => {
    if (!style.getPropertyValue(token).trim()) return [key, '']
    probe.style.color = `var(${token})`
    return [key, style.color]
  }))
  const headerRadius = Number.parseFloat(style.borderTopLeftRadius)
  probe.remove()
  return {
    scheme: document.body.hasAttribute('data-ds-dark-theme') ? 'dark' : 'light',
    ...colors,
    headerRadius,
  }
}
const showError = message => comfyErrorText(typeof message === 'string'
  ? message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
  : '') || text('Could not open the ComfyUI editor.')

const canvasErrors = {
  autoQueue: 'Turn off Run on Change in ComfyUI before applying changes.',
  stale: 'The canvas changed. Ask the agent again to review the current workflow.',
  unsupported: 'This version of ComfyUI does not expose the current canvas.',
  invalid: 'These changes could not be applied to the current workflow.',
  unavailable: 'Could not read the current ComfyUI canvas. Open a workflow and try again.',
}

function canvasResult(result) {
  if (!result || result.error) {
    const code = result?.error
    throw Object.assign(new Error(text(canvasErrors[code] ?? canvasErrors.unavailable)), { code })
  }
  return result
}

export function ComfyEditor({ instanceId, covered, readOnly, onManage, onOpenAccount }) {
  const frame = useRef(null)
  const [ready, setReady] = useState(false)
  const [failure, setFailure] = useState('')
  const [agentOpen, setAgentOpen] = useState(false)
  const bridge = globalThis.dsBotApp
  const accountLabel = t('MoMo account')
  const handoffLabel = text('Send to MoMo')
  const agentLabel = text('Workflow agent')
  const closeAgent = useCallback(() => setAgentOpen(false), [])
  const readCanvas = useCallback(async () => canvasResult(await bridge.readComfyCanvas(instanceId)), [bridge, instanceId])
  const applyChanges = useCallback(async payload => {
    if (readOnly || covered) throw new Error(text('This MoMo workspace is currently read-only.'))
    return canvasResult(await bridge.applyComfyCanvas(instanceId, payload))
  }, [bridge, covered, instanceId, readOnly])
  const sendMessage = useCallback(({ signal, ...request }) => comfyRequest('canvasChat', { ...request, instanceId }, signal), [instanceId])
  const loadTargets = useCallback(() => comfyRequest('canvasTargets', { instanceId }), [instanceId])

  useEffect(() => bridge.onComfyEditorError?.(error => {
    if (error?.instanceId === instanceId) setFailure(showError(error.message))
  }), [bridge, instanceId])

  useEffect(() => bridge.onComfyEditorAccount?.(requested => {
    if (!covered && requested === instanceId) onOpenAccount()
  }), [bridge, covered, instanceId, onOpenAccount])

  useEffect(() => bridge.onComfyEditorAgent?.(requested => {
    if (!covered && requested === instanceId) setAgentOpen(open => !open)
  }), [bridge, covered, instanceId])

  useLayoutEffect(() => {
    const area = frame.current
    if (!area || covered || failure) return undefined
    let raf = 0
    let pending = null
    let sentBounds = null
    let sentAppearance
    let sentAgentOpen
    let appearance = readAppearance(area)
    let active = false
    const park = () => {
      pending = null
      sentBounds = null
      sentAppearance = undefined
      sentAgentOpen = undefined
      if (!active) return
      active = false
      void bridge.hideComfyEditor().catch(() => {})
    }
    const measure = () => {
      raf = 0
      const box = area.getBoundingClientRect()
      const obstructed = document.hidden || [...document.querySelectorAll(COVER_SELECTOR)].some(element =>
        !area.contains(element) && getComputedStyle(element).visibility !== 'hidden' && rectsOverlap(box, element.getBoundingClientRect()))
      if (box.width <= 0 || box.height <= 0 || obstructed) { park(); return }
      const bounds = { x: box.left, y: box.top, width: box.width, height: box.height }
      const panelOpen = area.parentElement.hasAttribute('data-comfy-agent-open')
      if (pending || (sameBounds(sentBounds, bounds) && sentAppearance === appearance && sentAgentOpen === panelOpen)) return
      const request = {}
      pending = request
      active = true
      sentBounds = bounds
      sentAppearance = appearance
      sentAgentOpen = panelOpen
      void bridge.showComfyEditor({ instanceId, bounds, appearance, accountLabel, handoffLabel, agentLabel, agentOpen: panelOpen }).then(shown => {
        if (pending !== request) return
        if (shown) setReady(true)
        else setFailure(showError())
      }, error => {
        if (pending === request) setFailure(showError(error?.message))
      }).finally(() => {
        if (pending !== request) return
        pending = null
        schedule()
      })
    }
    const schedule = () => { if (!raf) raf = requestAnimationFrame(measure) }
    const onVisibility = () => {
      cancelAnimationFrame(raf)
      measure()
    }
    // An Electron child view is drawn above the MoMo renderer, including its dialogs.
    const overlays = new MutationObserver(schedule)
    overlays.observe(document.body, {
      childList: true, subtree: true, attributes: true,
      attributeFilter: ['role', 'data-leaving', 'hidden', 'aria-hidden', 'data-comfy-agent-open'],
    })
    const theme = new MutationObserver(records => {
      if (!records.some(record => record.type === 'attributes'
        || record.target.matches?.(THEME_STYLE)
        || [...record.addedNodes, ...record.removedNodes].some(node => node.matches?.(THEME_STYLE)))) return
      const next = readAppearance(area)
      if (Object.keys(next).every(key => next[key] === appearance[key])) return
      appearance = next
      schedule()
    })
    theme.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'data-bt-theme', 'style'] })
    theme.observe(document.head, { childList: true, subtree: true })
    const layout = new ResizeObserver(schedule)
    layout.observe(area)
    window.addEventListener('resize', schedule)
    document.addEventListener('visibilitychange', onVisibility)
    measure()
    return () => {
      cancelAnimationFrame(raf)
      overlays.disconnect()
      theme.disconnect()
      layout.disconnect()
      window.removeEventListener('resize', schedule)
      document.removeEventListener('visibilitychange', onVisibility)
      park()
    }
  }, [bridge, instanceId, covered, failure, accountLabel, handoffLabel, agentLabel])

  return h('div', { className: 'dsb-comfy-editor-layout', 'data-comfy-agent-open': agentOpen ? '' : undefined },
    h('section', { ref: frame, className: 'dsb-comfy-editor', 'aria-label': 'ComfyUI', 'data-comfy-editor-surface': '' },
    failure ? h(EmptyState, { className: 'dsb-comfy-editor-status' },
      h(StatusAlert, { error: failure }),
      h('div', { className: 'dsb-comfy-editor-actions' },
        h(ComfyButton, { label: 'Retry', onClick: () => { setReady(false); setFailure('') } }),
        h(ComfyButton, { label: 'Manage ComfyUI', onClick: () => onManage({ tab: 'runtime' }) })))
      : !ready && h(EmptyState, { className: 'dsb-comfy-editor-status' }, h('span', { role: 'status' }, text('Starting')))),
    h(ComfyAgentPanel, { open: agentOpen, readOnly: readOnly || covered, readCanvas, applyChanges, sendMessage, loadTargets, onClose: closeAgent }))
}
