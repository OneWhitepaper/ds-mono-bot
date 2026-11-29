import { MOMO_CAT_ART } from './momo-cat-art.js'

const { body, tail, eyes, silhouette } = MOMO_CAT_ART
const image = (src, x, y, width, height, extra = '') => `<image href="${src}" x="${x}" y="${y}" width="${width}" height="${height}" ${extra}/>`

// Keep the original fur and purple eye textures. The shared motion classes animate
// the separated face instead of squeezing an entire uploaded app icon.
const tailArt = `<g transform="translate(${tail.pivotX} ${tail.pivotY})"><g class="bt-momo-tail">${image(tail.image, tail.x - tail.pivotX, tail.y - tail.pivotY, tail.width, tail.height)}</g></g>`
const face = eyes.map((eye, index) => {
  const { image: src, x, y, width: w, height: h } = eye
  const id = `%MASK%cat-happy-${index}`
  const arc = `M${-w * .42} ${h * .06}Q0 ${-h * .35} ${w * .42} ${h * .06}L${w * .42} ${h * .19}Q0 ${-h * .12} ${-w * .42} ${h * .19}Z`
  return `<g transform="translate(${x + w / 2} ${y + h / 2})"><defs><clipPath id="${id}"><path d="${arc}"/></clipPath></defs>${image(src, -w / 2, -h / 2, w, h, 'class="bt-eye"')}<g class="bt-eye-happy" opacity="0" clip-path="url(#${id})">${image(src, -w / 2, -h / 2, w, h)}</g></g>`
}).join('')

export const MOMO_CAT = Object.freeze({
  label: 'MoMo cat',
  size: 100,
  path: silhouette,
  eyes: [],
  layers: '',
  artwork: `${tailArt}${image(body, 0, 0, 100, 100, 'class="bt-momo-body"')}<g class="bt-gaze"><g class="bt-eyes">${face}</g></g>`,
})
