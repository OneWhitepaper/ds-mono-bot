import { createElement as h } from 'react'
import { MoMoArtwork } from '../../../ds-bot/src/client/brand.js'

const artwork = Object.freeze({
  shape: 'momo-cat',
  src: new URL('../../src/start/momo-cat-ui.png', import.meta.url).href,
})

export function DesktopBrand({ children }) {
  return h(MoMoArtwork.Provider, { value: artwork }, children)
}
