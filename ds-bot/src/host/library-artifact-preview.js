import { mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { PREVIEW_EDGE, previewImage } from './preview.js'
import { drainFileHandle } from './safe-file.js'
import { parseXlsxBuffer } from './xlsx-preview.js'

const MAX_INPUT_BYTES = 16 * 1024 * 1024
const MAX_IMAGE_BYTES = 2 * 1024 * 1024
const MAX_TEXT_BYTES = 4096
const MAX_IMAGE_PIXELS = 24_000_000
const MAX_CLIENT_PIXELS = 12_000_000
const OFFICE_TIMEOUT_MS = 10_000
const MAX_OFFICE_CONVERSIONS = 2
const PNG_HEADER = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82])
const JPEG_FRAME_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf])
const RASTER_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const DIRECT_SHEETS = new Set(['.xlsx', '.xlsm'])
const CONVERTED_SHEETS = new Set(['.xls', '.ods'])
const OFFICE_PAGES = new Set(['.pdf', '.doc', '.docx', '.odt', '.ppt', '.pptx', '.odp'])
const TEXT_TYPES = new Set(['application/json', 'application/xml', 'application/yaml'])
const busy = () => Object.assign(new Error('Document thumbnails are busy.'), { code: 'bot/busy' })
let activeOfficeConversions = 0

function jpegDimensions(bytes) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return
  let offset = 2
  while (bytes[offset] === 0xff && offset + 8 < bytes.length) {
    while (bytes[offset] === 0xff) offset++
    const marker = bytes[offset++]
    if (offset + 7 > bytes.length || marker === 0xda || marker === 0xd9) return
    const length = bytes.readUInt16BE(offset)
    if (length < 2 || offset + length > bytes.length) return
    if (JPEG_FRAME_MARKERS.has(marker) && length >= 8) {
      return [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)]
    }
    offset += length
  }
}

function webpDimensions(bytes) {
  if (bytes.length < 30 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') return
  switch (bytes.toString('ascii', 12, 16)) {
    case 'VP8X': return [1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3)]
    case 'VP8L':
      if (bytes[20] === 0x2f) {
        const size = bytes.readUInt32LE(21)
        return [1 + (size & 0x3fff), 1 + ((size >>> 14) & 0x3fff)]
      }
      break
    case 'VP8 ':
      if (bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
        return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff]
      }
  }
}

function imageDimensions(bytes, mime) {
  switch (mime) {
    case 'image/png':
      if (bytes.length >= 24 && bytes.subarray(0, 16).equals(PNG_HEADER)) return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)]
      break
    case 'image/jpeg': return jpegDimensions(bytes)
    case 'image/gif':
      if (bytes.length >= 13 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) {
        return [bytes.readUInt16LE(6), bytes.readUInt16LE(8)]
      }
      break
    case 'image/webp': return webpDimensions(bytes)
  }
}

function imageResult(bytes, mime, width, height) {
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) return null
  return { kind: 'image', mime, base64: bytes.toString('base64'), width, height,
    ...((mime === 'image/gif' || Math.max(width, height) > PREVIEW_EDGE) && { resize: true }) }
}

async function rasterPreview(bytes, mime, signal) {
  const [width, height] = imageDimensions(bytes, mime) ?? []
  if (!width || !height || width * height > MAX_IMAGE_PIXELS) return null
  if (Math.max(width, height) > PREVIEW_EDGE) {
    const small = await previewImage(bytes, mime)
    signal.throwIfAborted()
    if (small) {
      const [w, h] = jpegDimensions(small) ?? []
      if (w && h) return imageResult(small, 'image/jpeg', w, h)
    }
  }
  if (width * height > MAX_CLIENT_PIXELS || Math.max(width, height) > 8192) return null
  return imageResult(bytes, mime, width, height)
}

async function textPreview({ handle, stat }, signal) {
  const bytes = Buffer.alloc(Math.min(stat.size, MAX_TEXT_BYTES))
  let offset = 0
  while (offset < bytes.length) {
    signal.throwIfAborted()
    const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
    if (!bytesRead) return null
    offset += bytesRead
  }
  const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: offset < stat.size })
  if (decoded.includes('\0')) return null
  const text = decoded.trim().split(/\r\n|\r|\n/, 12).map(line => line.slice(0, 140)).join('\n')
  return text ? { kind: 'text', text } : null
}

async function sheetPreview(bytes) {
  const { sheets: [sheet] } = await parseXlsxBuffer(bytes, {
    maxSheets: 1, maxRows: 6, maxCols: 5, maxWorkbookChars: 1200,
    maxEntryBytes: 8 * 1024 * 1024, maxTotalBytes: 16 * 1024 * 1024,
  })
  const rows = sheet.rows.map(row => row.map(cell => cell?.v?.slice(0, 48) ?? ''))
  return rows.some(row => row.some(Boolean)) ? { kind: 'table', rows } : null
}

async function officePreview(bytes, ext, signal) {
  if (activeOfficeConversions >= MAX_OFFICE_CONVERSIONS) throw busy()
  activeOfficeConversions += 1
  let directory
  let converter
  try {
    const { createConverter } = await import('@deepseek-ai/libreoffice-kit')
    signal.throwIfAborted()
    directory = await mkdtemp(join(tmpdir(), 'momo-thumbnail-'))
    const inputPath = join(directory, `source${ext}`)
    const file = await open(inputPath, 'wx', 0o600)
    try { await file.writeFile(bytes) } finally { await file.close() }
    signal.throwIfAborted()
    const isSheet = CONVERTED_SHEETS.has(ext)
    converter = await createConverter({
      timeoutMs: OFFICE_TIMEOUT_MS, maxInputBytes: MAX_INPUT_BYTES,
      maxOutputBytes: isSheet ? MAX_INPUT_BYTES : MAX_IMAGE_BYTES, fontMetadataCacheDirectory: false,
    })
    if (isSheet) {
      const outputPath = join(directory, 'preview.xlsx')
      await converter.convert({ inputPath, outputPath }, signal)
      const output = await open(outputPath, 'r')
      try { return await sheetPreview(await drainFileHandle(output, await output.stat(), MAX_INPUT_BYTES)) }
      finally { await output.close() }
    }
    const { images: [image] } = await converter.renderImages({
      inputPath, outputDir: join(directory, 'pages'), pages: [1], dpi: 32,
      maxPages: 1, maxDimension: 1024, maxPixels: 512 * 1024,
    }, signal)
    if (!image || image.byteLength > MAX_IMAGE_BYTES) return null
    const output = await open(image.path, 'r')
    try {
      const bytes = await drainFileHandle(output, await output.stat(), MAX_IMAGE_BYTES)
      return imageResult(bytes, 'image/png', image.width, image.height)
    } finally {
      await output.close()
    }
  } finally {
    await converter?.dispose().catch(() => {})
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {})
    activeOfficeConversions -= 1
  }
}

async function generatedPreview(entry, attachments, signal) {
  if (!RASTER_TYPES.has(entry.mime) || !attachments) return null
  if (typeof attachments.readImageRequest === 'function') {
    const image = await attachments.readImageRequest(entry.ref, {
      width: PREVIEW_EDGE, height: PREVIEW_EDGE, maxImageBytes: MAX_IMAGE_BYTES, imageTargetBytes: 256 * 1024,
    }, signal)
    signal.throwIfAborted()
    if (!RASTER_TYPES.has(image?.mediaType) || !image.data || image.data.byteLength > MAX_IMAGE_BYTES) return null
    const bytes = Buffer.from(image.data)
    const [width, height] = imageDimensions(bytes, image.mediaType) ?? []
    if (!width || !height || Math.max(width, height) > PREVIEW_EDGE) return null
    return imageResult(bytes, image.mediaType, width, height)
  }
  if (entry.ref.bytes > MAX_IMAGE_BYTES) return null
  const image = await attachments.readImage(entry.ref, signal)
  return image?.data && image.data.byteLength <= MAX_IMAGE_BYTES
    ? rasterPreview(Buffer.from(image.data), entry.mime, signal) : null
}

export async function artifactThumbnail(entry, { getFile, attachments, signal }) {
  if (entry.ref) return generatedPreview(entry, attachments, signal)
  const ext = extname(entry.path).toLowerCase()
  const text = entry.mime.startsWith('text/') || TEXT_TYPES.has(entry.mime)
  const sheet = DIRECT_SHEETS.has(ext)
  const office = CONVERTED_SHEETS.has(ext) || OFFICE_PAGES.has(ext)
  const raster = RASTER_TYPES.has(entry.mime)
  if (!text && !sheet && !office && !raster) return null
  const file = await getFile()
  let bytes
  try {
    if (text) return await textPreview(file, signal)
    if (file.stat.size > MAX_INPUT_BYTES) return null
    bytes = await drainFileHandle(file.handle, file.stat, MAX_INPUT_BYTES)
  } finally {
    await file.handle.close()
  }
  signal.throwIfAborted()
  if (raster) return rasterPreview(bytes, entry.mime, signal)
  if (sheet) return sheetPreview(bytes)
  return officePreview(bytes, ext, signal)
}
