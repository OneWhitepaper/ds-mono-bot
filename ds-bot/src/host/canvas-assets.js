import { open, realpath, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { CANVAS_MAX_ASSET_BYTES, CANVAS_MAX_ASSETS, CANVAS_MAX_BUNDLE_BYTES, CANVAS_MAX_PAGE_BYTES, canvasDirectory, canvasMime, canvasPath } from '../shared/canvas-assets.js'

const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b

async function verify(root, path, isProtectedData) {
  const lexical = resolve(root, path)
  const target = await realpath(lexical)
  if (!samePath(target, lexical) || await isProtectedData(target)) return null
  const info = await stat(target, { bigint: true })
  if (!info.isFile()) return null
  return { target, info }
}

export async function verifyCanvasHandle({ target, info }, handle) {
  const opened = await handle.stat({ bigint: true })
  return opened.isFile() && opened.dev === info.dev && opened.ino === info.ino
    && opened.size === info.size && samePath(await realpath(target), target)
}

function matchesMime(bytes, mime) {
  const ascii = (begin, end) => bytes.toString('ascii', begin, end)
  switch (mime) {
    case 'image/png': return bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    case 'image/jpeg': return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
    case 'image/gif': return ['GIF87a', 'GIF89a'].includes(ascii(0, 6))
    case 'image/webp': return ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP'
    case 'image/avif': return ascii(4, 8) === 'ftyp' && /avif|avis/u.test(ascii(8, 40))
    case 'font/woff': return ascii(0, 4) === 'wOFF'
    case 'font/woff2': return ascii(0, 4) === 'wOF2'
    case 'text/css': return !bytes.includes(0) && !/^\s*<(?:[!?]|[a-z])/iu.test(bytes.toString('utf8', 0, 200))
    default: return false
  }
}

async function readAsset(file, mime, byteLimit) {
  const { target, info } = file
  if (info.size > byteLimit) return null
  const handle = await open(target, 'r')
  try {
    if (!await verifyCanvasHandle(file, handle)) return null
    const size = Number(info.size)
    const buf = Buffer.alloc(size + 1)
    let length = 0
    while (length < buf.length) {
      const { bytesRead } = await handle.read(buf, length, buf.length - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    const bytes = buf.subarray(0, length)
    if (length !== size || !matchesMime(bytes, mime) || !await verifyCanvasHandle(file, handle)) return null
    return bytes
  } finally {
    await handle.close()
  }
}

export async function canvasPage(root, entry, path, isProtectedData) {
  if (!canvasPath(entry) || canvasMime(entry) !== 'text/html' || !canvasPath(path) || canvasMime(path) !== 'text/html') return null
  if (!path.startsWith(canvasDirectory(entry))) return null
  const manifest = await verify(root, entry, isProtectedData).catch(() => null)
  if (!manifest || manifest.info.size > CANVAS_MAX_PAGE_BYTES) return null
  const page = path === entry ? manifest : await verify(root, path, isProtectedData).catch(() => null)
  return page && page.info.size <= CANVAS_MAX_PAGE_BYTES ? page : null
}

export async function canvasAssets(root, entry, paths, isProtectedData, signal) {
  if (!Array.isArray(paths) || paths.length > CANVAS_MAX_ASSETS || !await canvasPage(root, entry, entry, isProtectedData)) return []
  const directory = canvasDirectory(entry)
  const files = []
  let remaining = CANVAS_MAX_BUNDLE_BYTES
  for (const path of new Set(paths)) {
    signal?.throwIfAborted()
    if (!canvasPath(path) || !path.startsWith(directory)) continue
    const mime = canvasMime(path)
    if (!mime) continue
    try {
      const file = await verify(root, path, isProtectedData)
      if (!file) continue
      if (mime === 'text/html') {
        if (file.info.size <= CANVAS_MAX_PAGE_BYTES) files.push({ path, mime })
        continue
      }
      const bytes = await readAsset(file, mime, Math.min(remaining, CANVAS_MAX_ASSET_BYTES))
      if (!bytes) continue
      remaining -= bytes.length
      files.push({ path, mime, base64: bytes.toString('base64') })
    } catch {}
  }
  return files
}
