import { createContext, createElement as h, useContext } from 'react'
import { BotMark } from './mark.js'
import { MOMO_MARK_EYES, MOMO_MARK_PATH, MOMO_MARK_STROKE_WIDTH, MOMO_MARK_VIEWBOX } from '../shared/brand.js'

export const MoMoArtwork = createContext(null)
export const useMoMoArtwork = () => useContext(MoMoArtwork)

const catLook = Object.freeze({ shape: 'momo-cat', color: 'violet' })
const brandBot = Object.freeze({ id: 'momo-brand' })

export function MoMoMark({ size = 24, className, state = 'idle' }) {
  const artwork = useMoMoArtwork()
  if (artwork?.shape === 'momo-cat') return h('span', {
    className: `bt-momo-art bt-momo-cat${className ? ` ${className}` : ''}`,
    style: { width: size, height: size }, 'data-state': state, 'aria-hidden': true,
  }, h(BotMark, { bot: brandBot, look: catLook, size, state, live: true }))
  const src = typeof artwork === 'string' ? artwork : null
  if (src) return h('img', {
    width: size, height: size, src, alt: '', draggable: false,
    className: className ? `bt-momo-art ${className}` : 'bt-momo-art', 'data-state': state, 'aria-hidden': true,
  })
  return h('svg', { width: size, height: size, viewBox: MOMO_MARK_VIEWBOX, className, 'data-state': state, 'aria-hidden': true },
    h('path', { d: MOMO_MARK_PATH, fill: 'none', stroke: 'currentColor', strokeWidth: MOMO_MARK_STROKE_WIDTH, strokeLinecap: 'round', strokeLinejoin: 'round' }),
    ...MOMO_MARK_EYES.map(eye => h('circle', { key: eye.cx, ...eye, fill: 'currentColor' })))
}
