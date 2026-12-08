import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const PATHS = new Set(['/v1/chat/completions', '/v1/responses', '/v1/messages', '/v1/models'])
const PROTOCOLS = { '/v1/chat/completions': 'openai-completions', '/v1/responses': 'openai-responses', '/v1/messages': 'anthropic-messages' }
const LIMIT = 32 * 1024 * 1024
const same = (a, b) => typeof a === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b))

export async function createMoMoAccountRelay({ account, fetch: fetcher = globalThis.fetch, onSettled = () => {} }) {
  const secret = randomBytes(32).toString('base64url')
  const active = new Set()
  let closed = false
  const unsubscribe = account.subscribe(status => {
    if (status.state === 'invalidating') for (const controller of active) controller.abort()
  })
  const server = createServer(async (req, res) => {
    const controller = new AbortController()
    active.add(controller)
    const abort = () => controller.abort()
    req.once('aborted', abort)
    res.once('close', abort)
    const error = (status, code) => {
      if (res.headersSent) { res.destroy(); return }
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ error: { message: code === 'catalog-model-unavailable' ? 'This MoMo Cloud model is no longer available. Choose an available model.' : 'MoMo cloud request could not complete.',
        type: status === 401 ? 'authentication_error' : 'connection_error', ...(code ? { code } : {}) } }))
    }
    try {
      const expectedHost = `127.0.0.1:${server.address().port}`
      const url = new URL(req.url ?? '/', `http://${expectedHost}`)
      const bearer = req.headers.authorization
      const apiKey = req.headers['x-api-key']
      const validCredential = bearer !== undefined
        ? same(bearer, `Bearer ${secret}`) && (apiKey === undefined || same(apiKey, secret))
        : url.pathname === '/v1/messages' && same(apiKey, secret)
      if (closed || req.headers.host !== expectedHost || req.headers.origin || req.headers['sec-fetch-site']
        || !validCredential) { error(401); return }
      const allowedQuery = url.search === '' || (url.pathname === '/v1/messages' && url.search === '?beta=true')
      if (!PATHS.has(url.pathname) || !allowedQuery || url.hash
        || (url.pathname === '/v1/models' ? req.method !== 'GET' : req.method !== 'POST')) { error(404); return }
      if (Number(req.headers['content-length']) > LIMIT) { error(413); return }
      const chunks = []
      let length = 0
      for await (const chunk of req) {
        length += chunk.length
        if (length > LIMIT) { error(413); return }
        chunks.push(chunk)
      }
      const auth = await account.relayCredentials()
      if (controller.signal.aborted || closed) return
      const headers = { authorization: `Bearer ${auth.token}`, accept: req.headers.accept === 'text/event-stream' ? 'text/event-stream' : 'application/json',
        'content-type': 'application/json', 'accept-encoding': 'identity' }
      let body
      if (req.method === 'POST') {
        body = Buffer.concat(chunks)
        if (typeof account.resolveChatCatalogModel === 'function') {
          let parsed
          try { parsed = JSON.parse(body) } catch { /* Legacy requests remain unchanged. */ }
          const route = await account.resolveChatCatalogModel(PROTOCOLS[url.pathname], parsed?.model, auth.generation, controller.signal)
          if (route) {
            body = JSON.stringify({ ...parsed, model: route.model })
            headers['x-momo-catalog-id'] = route.id
            url.searchParams.set('momo_catalog', '2')
          }
        }
      }
      if (auth.generation !== account.currentGeneration() || controller.signal.aborted || closed) return
      for (const name of ['anthropic-version', 'anthropic-beta', 'openai-beta']) {
        const value = req.headers[name]
        if (typeof value === 'string' && /^[\x20-\x7e]{1,512}$/.test(value)) headers[name] = value
      }
      const response = await fetcher(`${auth.issuer}${url.pathname}${url.search}`, { method: req.method, redirect: 'error', headers, signal: controller.signal,
        ...(body === undefined ? {} : { body }) })
      if (auth.generation !== account.currentGeneration() || closed || controller.signal.aborted) { error(401); return }
      const denied = response.status === 401 || response.status === 403
      const outgoing = { 'content-type': response.headers.get('content-type') ?? 'application/json', 'cache-control': 'no-store' }
      const requestId = ['x-request-id', 'x-oneapi-request-id']
        .map(name => response.headers.get(name))
        .find(value => value && /^[\x21-\x7e]{1,200}$/.test(value))
      if (requestId) outgoing['x-request-id'] = requestId
      res.writeHead(response.status, outgoing)
      res.flushHeaders()
      if (response.body) await pipeline(Readable.fromWeb(response.body), res)
      else res.end()
      // A gateway 403 can mean insufficient wallet funds or a model policy. Check
      // identity separately after forwarding it; never replay the inference call.
      if (denied) void account.checkRelayDenial?.(auth.generation)
      if (req.method === 'POST') void Promise.resolve(onSettled()).catch(() => {})
    } catch (failure) {
      if (!controller.signal.aborted) error(failure?.code === 'catalog-model-unavailable' ? 403 : failure?.code === 'needs-sign-in' ? 401 : 502, failure?.code === 'catalog-model-unavailable' ? failure.code : undefined)
    } finally {
      active.delete(controller)
      req.off('aborted', abort)
      res.off('close', abort)
    }
  })
  server.headersTimeout = 10_000
  server.requestTimeout = 120_000
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return {
    route: () => ({ baseURL: `http://127.0.0.1:${server.address().port}/v1`, secret }),
    async close() {
      closed = true; unsubscribe()
      for (const controller of active) controller.abort()
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    },
  }
}
