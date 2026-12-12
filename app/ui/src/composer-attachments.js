import { call } from '../../../ds-bot/src/client/api.js'
import { fileSizeText } from '../../../ds-bot/src/client/dsh-primitives.js'
import { t } from '../../../ds-bot/src/client/i18n.js'

const STAGED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
const FALLBACK_MAX_ATTACHMENT_BYTES = 16 * 1024 * 1024
// Fallback matching host STAGED_TOTAL_MAX (64 MB) when host limits are not yet hydrated.
const FALLBACK_MAX_BATCH_BYTES = 64 * 1024 * 1024
export const stagedByteCost = (size, isImage) => (isImage ? Math.ceil(size / 3) * 4 : size)

export function attachmentLimitsOf(roster) {
  const raw = roster?.imageLimits
  const maxImageBytes = Number.isFinite(raw?.maxImageBytes) && raw.maxImageBytes > 0
    ? raw.maxImageBytes
    : FALLBACK_MAX_ATTACHMENT_BYTES
  const maxFileBytes = Number.isFinite(raw?.maxFileBytes) && raw.maxFileBytes > 0
    ? raw.maxFileBytes
    : FALLBACK_MAX_ATTACHMENT_BYTES
  const maxBatchBytes = Number.isFinite(raw?.maxBatchBytes) && raw.maxBatchBytes > 0
    ? raw.maxBatchBytes
    : FALLBACK_MAX_BATCH_BYTES
  const maxImagesPerMessage = Number.isFinite(raw?.maxImagesPerMessage) && raw.maxImagesPerMessage > 0
    ? raw.maxImagesPerMessage
    : null
  const maxMessageImageBytes = Number.isFinite(raw?.maxMessageImageBytes) && raw.maxMessageImageBytes > 0
    ? raw.maxMessageImageBytes
    : null
  const imageTypes = Array.isArray(raw?.mediaTypes) && raw.mediaTypes.length > 0
    ? new Set(raw.mediaTypes)
    : STAGED_IMAGE_TYPES
  return { maxImageBytes, maxFileBytes, maxBatchBytes, maxImagesPerMessage, maxMessageImageBytes, imageTypes }
}

function makeUploadAbortError() {
  const err = new Error('Upload aborted')
  err.name = 'AbortError'
  return err
}

export async function stageSingleAttachment(item, actions, { sessionId = '', onProgress, signal } = {}) {
  if (signal?.aborted) throw makeUploadAbortError()
  if (typeof actions?.uploadAttachment === 'function') {
    onProgress?.(5)
    try {
      const staged = await actions.uploadAttachment(item.file, {
        isImage: item.isImage,
        mediaType: item.mediaType,
        name: item.name,
        sessionId,
        onProgress,
        signal,
      })
      if (signal?.aborted) throw makeUploadAbortError()
      onProgress?.(100)
      return staged.id
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) throw makeUploadAbortError()
      if (error?.code !== 'bot/upload-unavailable') throw error
      // Older hosts without POST /api/bot/upload fall back cleanly to base64 JSON RPC.
    }
  }
  onProgress?.(20)
  const base64 = await fileToBase64(item.file, signal)
  if (signal?.aborted) throw makeUploadAbortError()
  onProgress?.(65)
  if (item.isImage) {
    const staged = await (typeof actions?.stageImage === 'function'
      ? actions.stageImage(item.mediaType, base64, item.name, signal)
      : call('stage-image', { mediaType: item.mediaType, data: base64, name: item.name }, signal))
    if (signal?.aborted) throw makeUploadAbortError()
    onProgress?.(100)
    return staged.id
  }
  const staged = await (typeof actions?.stageFile === 'function'
    ? actions.stageFile(item.name, base64, item.mediaType, signal)
    : call('stage-file', { name: item.name, data: base64, mediaType: item.mediaType }, signal))
  if (signal?.aborted) throw makeUploadAbortError()
  onProgress?.(100)
  return staged.id
}

export async function stageAttachmentItems(items, actions, { forceReupload = false, pendingUploads = null, limits = null, sessionId = '' } = {}) {
  if (!Array.isArray(items) || items.length === 0) return { images: [], files: [], hadPreStaged: false, stagedById: new Map() }
  const maxBatch = limits?.maxBatchBytes ?? FALLBACK_MAX_BATCH_BYTES
  const batchCost = items.reduce((sum, item) => sum + stagedByteCost(item.size, item.isImage), 0)
  if (batchCost > maxBatch) {
    throw new Error(t('File too large (max {size})', { size: fileSizeText(maxBatch) }))
  }
  const imageItems = items.filter(item => item.isImage)
  if (Number.isFinite(limits?.maxImagesPerMessage) && imageItems.length > limits.maxImagesPerMessage) {
    throw new Error(t('Too many images (max {count})', { count: limits.maxImagesPerMessage }))
  }
  if (Number.isFinite(limits?.maxMessageImageBytes)) {
    const totalImgBytes = imageItems.reduce((sum, item) => sum + (Number.isFinite(item.size) ? item.size : 0), 0)
    if (totalImgBytes > limits.maxMessageImageBytes) {
      throw new Error(t('Images too large (max {size} total)', { size: fileSizeText(limits.maxMessageImageBytes) }))
    }
  }
  const images = []
  const files = []
  const stagedById = new Map()
  let hadPreStaged = false
  for (const item of items) {
    if (item.libraryReference) continue
    let stagedId = !forceReupload && typeof item.stagedId === 'string' && item.stagedId !== '' ? item.stagedId : null
    if (stagedId) hadPreStaged = true
    if (!stagedId && !forceReupload && pendingUploads?.has?.(item.id)) {
      try {
        stagedId = await pendingUploads.get(item.id)
        if (stagedId) hadPreStaged = true
      } catch {
        stagedId = null
      }
    }
    if (!stagedId) {
      stagedId = await stageSingleAttachment(item, actions, { sessionId })
    }
    if (stagedId && item?.id) stagedById.set(item.id, stagedId)
    if (item.isImage) images.push(stagedId)
    else files.push(stagedId)
  }
  return { images, files, hadPreStaged, stagedById }
}

export function bytesToBase64(bytes) {
  if (typeof globalThis.btoa === 'function') {
    const CHUNK = 0x2000
    let binary = ''
    for (let i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
    }
    return globalThis.btoa(binary)
  }
  if (typeof globalThis.Buffer === 'function') {
    return globalThis.Buffer.from(bytes).toString('base64')
  }
  return ''
}

async function fileToBase64(file, signal) {
  if (signal?.aborted) throw makeUploadAbortError()
  if (typeof file?.arrayBuffer === 'function') {
    const buf = await file.arrayBuffer()
    if (signal?.aborted) throw makeUploadAbortError()
    return bytesToBase64(new Uint8Array(buf))
  }
  if (typeof globalThis.FileReader === 'function') {
    return new Promise((resolve, reject) => {
      const reader = new globalThis.FileReader()
      const onAbort = () => {
        try { reader.abort() } catch {}
        reject(makeUploadAbortError())
      }
      signal?.addEventListener?.('abort', onAbort, { once: true })
      reader.onload = () => {
        signal?.removeEventListener?.('abort', onAbort)
        if (signal?.aborted) { reject(makeUploadAbortError()); return }
        const result = String(reader.result ?? '')
        const comma = result.indexOf(',')
        resolve(comma >= 0 ? result.slice(comma + 1) : result)
      }
      reader.onerror = () => {
        signal?.removeEventListener?.('abort', onAbort)
        reject(reader.error ?? new Error(t('Failed to read file')))
      }
      reader.readAsDataURL(file)
    })
  }
  return ''
}

/**
 * Extracts attachable files from a drop or paste `DataTransfer`, skipping directories
 * detected via `webkitGetAsEntry()?.isDirectory` so folders are never read as 0-byte files.
 */
export function extractDroppedFiles(dataTransfer) {
  if (!dataTransfer) return { files: [], skippedDirs: 0 }
  const files = []
  let skippedDirs = 0
  const items = dataTransfer.items ? Array.from(dataTransfer.items) : []
  if (items.length > 0) {
    let sawFileItem = false
    for (const item of items) {
      if (item?.kind !== 'file') continue
      sawFileItem = true
      if (typeof item.webkitGetAsEntry === 'function') {
        try {
          const entry = item.webkitGetAsEntry()
          if (entry?.isDirectory === true) {
            skippedDirs += 1
            continue
          }
        } catch { /* ignore unavailable entry */ }
      }
      if (typeof item.getAsFile === 'function') {
        const file = item.getAsFile()
        if (file) files.push(file)
      }
    }
    if (sawFileItem || skippedDirs > 0) return { files, skippedDirs }
  }
  return { files: dataTransfer.files ? Array.from(dataTransfer.files) : [], skippedDirs: 0 }
}

export function filesFromClipboard(clipboardData) {
  return extractDroppedFiles(clipboardData)
}
