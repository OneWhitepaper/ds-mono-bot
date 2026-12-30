import { createServer } from 'node:http'

// Only the owned Bun process knows this endpoint and its per-launch credential.
export async function createToonflowDesktop({ credential, invoke }) {
  let origin
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/' || 'http://' + request.headers.host !== origin
        || request.headers.origin || request.headers.authorization !== 'Bearer ' + credential) {
      response.writeHead(403).end()
      return
    }
    try {
      let length = 0
      const chunks = []
      for await (const chunk of request) {
        length += chunk.length
        if (length > 140 * 1024 * 1024) throw new Error('Desktop request is too large.')
        chunks.push(chunk)
      }
      const { method, args } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (typeof method !== 'string' || !Array.isArray(args) || args.length > 3) throw new Error('Invalid desktop request.')
      const value = await invoke(method, ...args)
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      response.end(JSON.stringify({ value: value ?? null }))
    } catch {
      if (!response.headersSent) response.writeHead(400)
      response.end()
    }
  })
  server.requestTimeout = 300_000
  await new Promise((ready, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ready) })
  origin = 'http://127.0.0.1:' + server.address().port
  return {
    origin,
    async close() {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    },
  }
}
