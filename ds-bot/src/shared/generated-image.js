export const IMAGE_GENERATION_TOOL = 'generate_image'
export const IMAGE_EDIT_TOOL = 'edit_image'
export const IMAGE_GENERATION_META = 'momo-image-generation'
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])
const REFERENCE_MIME = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' }

export function imageReferenceFileMediaType(name) {
  const match = /^momo-image-reference-[1-4]\.(png|jpg|webp)$/.exec(name ?? '')
  return match ? REFERENCE_MIME[match[1]] : undefined
}

export const isUserPhoto = block => block?.type === 'image'
  || (block?.type === 'file' && imageReferenceFileMediaType(block.attachment?.name) !== undefined)

export const isImageTool = name => name === IMAGE_GENERATION_TOOL || name === IMAGE_EDIT_TOOL

export function generatedImageRef(meta) {
  if (meta?.kind !== IMAGE_GENERATION_META || !['cloud', 'custom'].includes(meta.source)) return undefined
  const ref = meta.image
  return typeof ref?.attachmentId === 'string' && ref.attachmentId.length > 0 && IMAGE_TYPES.has(ref.mediaType)
    && [ref.width, ref.height, ref.bytes].every(value => Number.isSafeInteger(value) && value > 0) ? ref : undefined
}
