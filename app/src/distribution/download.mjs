import { lstat, mkdir, open, rename, rm, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { artifactUrl, failure } from './catalog.mjs'
import { fileHash } from './files.mjs'

async function length(path) {
  try {
    const info = await lstat(path)
    if (!info.isFile()) throw failure('storage')
    return info.size
  } catch (error) {
    if (error.code === 'ENOENT') return 0
    throw error
  }
}

async function receive({ url, fetch, entry, signal, progress }, part, start) {
  const controller = new AbortController()
  const request = AbortSignal.any([controller.signal, signal])
  let timer
  function resetTimeout() {
    clearTimeout(timer)
    timer = setTimeout(() => controller.abort(failure('timeout')), 30000)
  }
  resetTimeout()
  try {
    const headers = { 'Accept-Encoding': 'identity' }
    if (start) headers.Range = 'bytes=' + start + '-'
    const response = await fetch(url, { headers, signal: request, redirect: 'error', credentials: 'omit' })
    if (response.url && response.url !== url) throw failure('origin')
    if (response.status === 200) start = 0
    else if (response.status === 206) {
      const range = 'bytes ' + start + '-' + (entry.size - 1) + '/' + entry.size
      if (response.headers.get('content-range') !== range) throw failure('range')
    } else throw failure('http-' + response.status)
    const size = response.headers.get('content-length')
    if (size !== null && Number(size) !== entry.size - start) throw failure('range')
    let received = start
    const began = Date.now()
    let last = 0
    const target = await open(part, start ? 'a' : 'w', 0o600)
    try {
      await pipeline(response.body, async body => {
        for await (const chunk of body) {
          resetTimeout()
          if (received + chunk.length > entry.size) throw failure('range')
          // The pause control must only see bytes already written to the partial file.
          await target.writeFile(chunk)
          received += chunk.length
          const now = Date.now()
          if (now - last > 180 || received === entry.size) {
            const speed = Math.round((received - start) * 1000 / Math.max(50, now - began))
            progress({ state: 'downloading', received, total: entry.size, speed })
            last = now
          }
        }
      }, { signal: request })
    } finally {
      await target.close()
    }
    if (received !== entry.size) throw failure('network')
  } catch (error) {
    if (request.aborted) throw request.reason
    controller.abort()
    throw error
  } finally {
    clearTimeout(timer)
  }
}

export async function download({ config, entry, cache, fetch, signal, progress, repair }) {
  const url = artifactUrl(config.origin, entry.path)
  await mkdir(cache, { recursive: true, mode: 0o700 })
  const file = join(cache, entry.sha256 + '.tgz')
  const part = file + '.part'
  if (!repair && await length(file) === entry.size && await fileHash(file, 'sha256', signal) === entry.sha256) {
    const disk = await statfs(cache)
    if (disk.bavail * disk.bsize < entry.unpacked + 16 * 1024 * 1024) throw failure('space')
    return file
  }
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    let start = await length(part)
    if (start > entry.size) {
      await rm(part)
      start = 0
    }
    const disk = await statfs(cache)
    if (disk.bavail * disk.bsize < entry.size - start + entry.unpacked + 16 * 1024 * 1024) throw failure('space')
    try {
      if (start < entry.size) {
        progress({ state: 'downloading', received: start, total: entry.size, speed: 0 })
        await receive({ url, fetch, entry, signal, progress }, part, start)
      }
      progress({ state: 'verifying', received: entry.size, total: entry.size, speed: 0 })
      if (await fileHash(part, 'sha256', signal) !== entry.sha256) throw failure('checksum')
      await rename(part, file)
      return file
    } catch (error) {
      signal.throwIfAborted()
      if (['range', 'http-416', 'checksum'].includes(error.code)) await rm(part, { force: true })
      if (attempt >= 2 || ['origin', 'ENOSPC', 'EACCES', 'EPERM', 'http-404', 'http-403'].includes(error.code) ||
          (error.code === 'checksum' && !start)) throw error
      progress({ state: 'retrying', speed: 0 })
      await delay(600 * 2 ** attempt, undefined, { signal })
    }
  }
}
