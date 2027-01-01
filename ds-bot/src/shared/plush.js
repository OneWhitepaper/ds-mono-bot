// A plush character keeps the fur and embroidery of one supplied picture, cut into
// layers by its script in dev/. The shared motion classes move the separated face, so
// it blinks and looks around instead of squeezing an entire picture.
const image = (src, x, y, width, height, extra = '') => `<image href="${src}" x="${x}" y="${y}" width="${width}" height="${height}" ${extra}/>`
const layer = ({ image: src, x, y, width, height }) => image(src, x, y, width, height)

// `key` tells the clip paths of one character from another's. `mouth` is for a face
// embroidered as one piece: it travels with the eyes, which would otherwise run over it.
export function plushCharacter(label, key, { body, tail, eyes, mouth, silhouette }) {
  const tailArt = tail ? `<g transform="translate(${tail.pivotX} ${tail.pivotY})"><g class="bt-momo-tail">${image(tail.image, tail.x - tail.pivotX, tail.y - tail.pivotY, tail.width, tail.height)}</g></g>` : ''
  const face = eyes.map((eye, index) => {
    const { image: src, x, y, width: w, height: h } = eye
    const id = `%MASK%${key}-happy-${index}`
    const arc = `M${-w * .42} ${h * .06}Q0 ${-h * .35} ${w * .42} ${h * .06}L${w * .42} ${h * .19}Q0 ${-h * .12} ${-w * .42} ${h * .19}Z`
    return `<g transform="translate(${x + w / 2} ${y + h / 2})"><defs><clipPath id="${id}"><path d="${arc}"/></clipPath></defs>${image(src, -w / 2, -h / 2, w, h, 'class="bt-eye"')}<g class="bt-eye-happy" opacity="0" clip-path="url(#${id})">${image(src, -w / 2, -h / 2, w, h)}</g></g>`
  }).join('')
  return Object.freeze({
    label,
    size: 100,
    path: silhouette,
    eyes: [],
    layers: '',
    artwork: `${tailArt}${image(body, 0, 0, 100, 100, 'class="bt-momo-body"')}<g class="bt-gaze"><g class="bt-eyes">${face}${mouth ? layer(mouth) : ''}</g></g>`,
  })
}
