import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, rename, rm, statfs } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'

async function sizeOf(path) {
  const stat = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (stat !== undefined && !stat.isFile()) throw new Error('Archive cache entry is not a regular file.')
  return stat?.size ?? 0
}

async function matches(path, asset, signal) {
  if (asset.size !== undefined && await sizeOf(path) !== asset.size) return false
  if (await sizeOf(path) === 0) return false
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk)
  return hash.digest('hex') === asset.sha256
}

export async function verifySpace(path, required) {
  const { bsize, bavail } = await statfs(path)
  if (bsize * bavail < required) throw new Error('The selected disk does not have enough free space.')
}

class DownloadError extends Error {
  constructor(status) {
    super(`Archive download failed (HTTP ${status}).`)
    this.retryable = status === 408 || status === 429 || status >= 500
  }
}

const archivePath = (directory, asset) => join(directory, `${asset.sha256}-${basename(asset.url)}`)

export async function removeCachedArchive(directory, asset) {
  const path = archivePath(directory, asset)
  await Promise.all([rm(path, { force: true }), rm(`${path}.partial`, { force: true })])
}

export async function materializeArchive(asset, { directory, localArchive, signal, report = () => {}, fetchImpl = fetch, retryDelays = [1000, 4000] }) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const target = archivePath(directory, asset)
  if (!localArchive) {
    if (await matches(target, asset, signal)) return target
    await rm(target, { force: true })
  }
  const partial = localArchive ? `${target}.${randomUUID()}.import` : `${target}.partial`
  let discardPartial = Boolean(localArchive)

  async function save(source, offset, expected) {
    let count = offset
    const monitor = new Transform({
      transform(chunk, _encoding, callback) {
        count += chunk.length
        if (expected !== undefined && count > expected) {
          discardPartial = true
          callback(new Error('Archive exceeded the expected size.'))
          return
        }
        report(count, expected)
        callback(null, chunk)
      },
    })
    await pipeline(source, monitor, createWriteStream(partial, { flags: offset === 0 ? 'w' : 'a', mode: 0o600 }), { signal })
    if (expected !== undefined && count !== expected) throw new Error('Archive download ended early.')
  }

  try {
    if (localArchive) {
      if (await sizeOf(localArchive) === 0) throw new Error('The selected archive is empty.')
      await save(createReadStream(localArchive, { signal }), 0, asset.size)
    } else {
      for (let attempt = 0; ; attempt += 1) {
        signal?.throwIfAborted()
        let offset = await sizeOf(partial)
        if (asset.size !== undefined && offset > asset.size) {
          await rm(partial, { force: true })
          offset = 0
        }
        if (asset.size !== undefined && offset === asset.size) break
        try {
          const headers = { 'accept-encoding': 'identity', ...(offset > 0 ? { range: `bytes=${offset}-` } : {}) }
          const response = await fetchImpl(asset.url, { headers, signal })
          if (!response.ok || !response.body) {
            await response.body?.cancel()
            throw new DownloadError(response.status)
          }
          let expected = asset.size
          if (response.status === 206) {
            const range = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(response.headers.get('content-range') ?? '')
            if (!range || Number(range[1]) !== offset || Number(range[2]) !== Number(range[3]) - 1
              || (expected !== undefined && expected !== Number(range[3]))) {
              await response.body.cancel()
              await rm(partial, { force: true })
              throw new Error('The download server rejected the resume position.')
            }
            expected ??= Number(range[3])
          }
          await save(Readable.fromWeb(response.body), response.status === 206 ? offset : 0, expected)
          break
        } catch (error) {
          signal?.throwIfAborted()
          if (error.retryable === false || discardPartial || attempt === retryDelays.length) throw error
          await delay(retryDelays[attempt], undefined, { signal })
        }
      }
    }
    if (!await matches(partial, asset, signal)) {
      discardPartial = true
      throw new Error('The archive SHA-256 does not match the release manifest.')
    }
    await rename(partial, target)
    return target
  } finally {
    if (discardPartial) await rm(partial, { force: true })
  }
}
