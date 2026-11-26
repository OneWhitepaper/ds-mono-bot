import { createElement as h } from 'react'
import { MOMO_MARK_EYES, MOMO_MARK_PATH, MOMO_MARK_STROKE_WIDTH, MOMO_MARK_VIEWBOX } from '../shared/brand.js'

export function MoMoMark({ size = 24, className, state }) {
  return h('svg', { width: size, height: size, viewBox: MOMO_MARK_VIEWBOX, className, 'data-state': state, 'aria-hidden': true },
    h('path', { d: MOMO_MARK_PATH, fill: 'none', stroke: 'currentColor', strokeWidth: MOMO_MARK_STROKE_WIDTH, strokeLinecap: 'round', strokeLinejoin: 'round' }),
    ...MOMO_MARK_EYES.map(eye => h('circle', { key: eye.cx, ...eye, fill: 'currentColor' })))
}
