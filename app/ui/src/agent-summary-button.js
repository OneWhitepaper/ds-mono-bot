import { createElement as h } from 'react'
import { summaryText } from './agent-summary-copy.js'

export function SummaryIcon() {
  return h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.45, strokeLinecap: 'round', 'aria-hidden': true },
    h('circle', { cx: 5, cy: 6.5, r: 1.55 }),
    h('circle', { cx: 5, cy: 13.5, r: 1.55 }),
    h('path', { d: 'M9.5 6.5h7M9.5 13.5h5.5' }))
}

export function AgentSummaryButton({ id, open, buttonRef, onToggle, onWarm }) {
  return h('button', {
    type: 'button', ref: buttonRef, className: 'bt-icon-btn dsb-agent-summary-button',
    'aria-label': summaryText('Session summary'), 'aria-controls': open ? id : undefined, 'aria-expanded': open,
    title: summaryText('Session summary'), onClick: onToggle, onPointerEnter: onWarm, onFocus: onWarm,
  }, h(SummaryIcon))
}
