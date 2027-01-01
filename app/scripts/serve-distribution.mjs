// A loopback-only origin for the same files and Range responses as production.
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { artifactUrl, catalogPath, trustConfig, verifyCatalog } from '../src/distribution/catalog.mjs'
import { readJson } from '../src/distribution/files.mjs'

export function previewServer(directory, onRequest = () => {}) {
  return createServer(async (request, response) => {
    try {
      const path = request.url === '/' ? '/index.html' : request.url
      if (!['HEAD', 'GET'].includes(request.method)) return response.writeHead(405).end()
      if (path !== '/index.html' && path !== catalogPath) artifactUrl('', path)
      const file = join(directory, path)
      const { size } = await stat(file)
      const range = request.headers.range
      const match = /^bytes=(\d+)-(\d*)$/u.exec(range)
      const start = Number(match?.[1] ?? 0)
      const end = match?.[2] ? Math.min(size - 1, Number(match[2])) : size - 1
      if (range && (!match || start > end)) return response.writeHead(416, { 'Content-Range': 'bytes */' + size }).end()
      onRequest(path, start)
      if (range) response.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + size)
      response.writeHead(range ? 206 : 200, {
        'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, 'Cache-Control': 'no-store',
        'Content-Type': path === '/index.html' ? 'text/html; charset=utf-8' : path === catalogPath ? 'application/json' : 'application/octet-stream',
      })
      if (request.method === 'HEAD') return response.end()
      await pipeline(createReadStream(file, { start, end }), response)
    } catch {
      if (!response.headersSent) response.writeHead(404).end()
      else response.destroy()
    }
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const directory = fileURLToPath(new URL('../.build/distribution/', import.meta.url))
  const config = trustConfig(await readJson(join(directory, 'distribution.json')), { development: true })
  verifyCatalog(config, await readJson(join(directory, catalogPath)))
  const url = new URL(config.origin)
  if (url.hostname !== '127.0.0.1') throw new Error('Preview expects a loopback URL')
  previewServer(directory).listen(Number(url.port), '127.0.0.1', () => console.log(config.origin))
}
