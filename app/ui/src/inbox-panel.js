import { createElement as h, useLayoutEffect, useState } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { InboxPane } from '../../../ds-bot/src/client/inbox.js'
import { spring, SPRING_SHAPE } from '../../../ds-bot/src/client/motion.js'

const MIN_CHAT_WIDTH = 420
const MIN_PANEL_WIDTH = 360

export function inboxPanelLayout({ viewport, paneLeft = 0, expanded = false }) {
  const value = typeof viewport === 'number' ? viewport : viewport?.width
  const total = Number.isFinite(value) ? Math.max(0, value) : 0
  const left = Number.isFinite(paneLeft) ? Math.max(0, Math.min(total, paneLeft)) : 0
  const available = total - left
  const overlay = available < MIN_CHAT_WIDTH + MIN_PANEL_WIDTH
  return { available, overlay, width: overlay ? available : Math.min(expanded ? 640 : 400, available - MIN_CHAT_WIDTH) }
}

export function reserveInboxSpace(center, width) {
  if (!center?.style || !(width > 0)) return () => {}
  const style = center.style
  const previous = ['margin-right', 'width'].map(name => ({
    name, value: style.getPropertyValue(name), priority: style.getPropertyPriority(name),
  }))
  // BotPanel writes a stylesheet while its exit finishes; inline ownership keeps that
  // old panel from reclaiming the conversation column underneath the inbox.
  style.setProperty('margin-right', `${width}px`, 'important')
  style.setProperty('width', 'auto', 'important')
  return () => {
    for (const { name, value, priority } of previous) {
      if (value) style.setProperty(name, value, priority)
      else style.removeProperty(name)
    }
  }
}

export function InboxPanel({ paneLeft, viewport, leaving = false, actions, ...props }) {
  const [expanded, setExpanded] = useState(false)
  const { width, overlay } = inboxPanelLayout({ paneLeft, viewport, expanded })

  useLayoutEffect(() => {
    actions.setInboxOverlay?.(overlay && !leaving)
    return () => actions.setInboxOverlay?.(false)
  }, [actions, overlay, leaving])

  useLayoutEffect(() => {
    if (overlay || leaving || typeof document === 'undefined') return undefined
    return reserveInboxSpace(document.querySelector('[data-bt-center]'), width)
  }, [width, overlay, leaving])

  return h('aside', {
    className: 'dsb-inbox-panel', 'aria-label': t('Inbox'),
    inert: leaving ? true : undefined,
    'data-overlay': overlay ? '' : undefined,
    'data-expanded': expanded ? '' : undefined,
    'data-leaving': leaving ? '' : undefined,
    style: { '--momo-inbox-width': `${width}px` },
  }, h(InboxPane, {
    ...props, actions, paneLeft, embedded: true, expanded, leaving, overlay,
    onToggleExpanded: () => setExpanded(value => !value),
  }))
}

export const INBOX_PANEL_CSS = `
.dsb-inbox-panel{position:fixed;top:var(--bt-chrome-top,0px);right:0;bottom:0;z-index:44;display:flex;flex-direction:column;min-width:0;width:var(--momo-inbox-width);max-width:100vw;box-sizing:border-box;border-left:1px solid var(--bt-line);background:var(--bt-main);color:var(--bt-ink);font-family:var(--bt-font);transform:translateX(0);transition:${spring(SPRING_SHAPE, 'width', 'transform')},opacity .12s ease}
@starting-style{.dsb-inbox-panel{transform:translateX(100%);opacity:0}}
.dsb-inbox-panel[data-leaving]{transform:translateX(100%);opacity:0;pointer-events:none}
.dsb-inbox-panel .bt-ib-page{width:100%;min-height:0}
.dsb-inbox-panel .bt-ib-top{padding:14px 16px 12px}
.dsb-inbox-panel .bt-ib-top-in{max-width:none}
.dsb-inbox-panel .bt-ib-head-row{align-items:flex-start;gap:8px}
.dsb-inbox-panel .bt-ib-head-left{flex:1;flex-direction:column;align-items:stretch;gap:10px}
.dsb-inbox-panel .bt-ib-title{display:flex;align-items:center;gap:8px;min-height:28px}
.dsb-inbox-panel .bt-ib-top h1{font-size:15px;line-height:20px;letter-spacing:normal}
.dsb-inbox-panel .bt-ib-head-actions{display:flex;align-items:center;gap:4px;flex:none}
.dsb-inbox-panel .bt-ib-seg{align-self:flex-start;max-width:100%}
.dsb-inbox-panel .bt-ib-seg button{padding:0 10px;font-size:12px}
.dsb-inbox-panel .bt-ib-scroll{padding:16px 16px 28px;gap:20px}
.dsb-inbox-panel .bt-ib-scroll>*{max-width:none}
.dsb-inbox-panel .bt-ib-bar,.dsb-inbox-panel .bt-ib-compact{flex-wrap:wrap}
.dsb-inbox-panel .bt-ib-who{flex:1;flex-wrap:wrap}
.dsb-inbox-panel .bt-ib-compact-text,.dsb-inbox-panel .bt-ib-detail{overflow-wrap:anywhere}
.dsb-inbox-panel .bt-ib-detail{min-width:0}
body[data-bt-effects=off] .dsb-inbox-panel{transition:none}
@media(prefers-reduced-motion:reduce){.dsb-inbox-panel{transition:none}}
`
