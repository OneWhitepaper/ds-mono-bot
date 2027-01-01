import { createElement as h } from 'react'
import { MAIN_LOOK } from '../shared/characters.js'
import { BotMark } from './mark.js'
import { memo } from './memo.js'

export const ReleaseFoil = memo(function ReleaseFoil() {
  return h('div', { className: 'bt-rn-stub', 'aria-hidden': true },
    h('span', { className: 'bt-rn-seal' },
      h(BotMark, { look: MAIN_LOOK, size: 24 })))
})
