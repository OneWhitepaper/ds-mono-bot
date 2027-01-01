import { MOMO_COMPANIONS_ART } from './momo-companions-art.js'
import { plushCharacter } from './plush.js'

// The MoMo cat's friends, by character id.
export const MOMO_COMPANIONS = Object.freeze({
  'momo-bunny': plushCharacter('MoMo bunny', 'bunny', MOMO_COMPANIONS_ART.bunny),
  'momo-bear': plushCharacter('MoMo bear', 'bear', MOMO_COMPANIONS_ART.bear),
  'momo-star': plushCharacter('MoMo star', 'star', MOMO_COMPANIONS_ART.star),
})
