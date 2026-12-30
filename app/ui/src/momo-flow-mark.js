import { createElement as h } from 'react'

export function FlowMark({ size = 24 }) {
  const src = new URL('../../assets/momo-canvas-brush.ico?no-inline', import.meta.url).href
  return h('img', { src, alt: '', width: size, height: size })
}
