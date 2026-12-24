import { AsyncLocalStorage } from 'node:async_hooks'
import { readChatImportStream } from '../shared/chat-import-stream.js'
import { serviceOf } from './services.js'

const PREFIX = '/api/bot/chat-import'
const UPSTREAM = '/api/deepseek-chat-import'
const HEADERS = { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store, no-transform' }
const refuse = (request, status) => {
  void request.body?.cancel().catch(() => {})
  return new Response(null, { status })
}

export function installChatImport(rt, adoptSessions) {
  const { ctx } = rt
  if (rt.config?.ownWindow !== true && process.env.DS_BOT_APP !== '1') return
  const connection = serviceOf(ctx, 'connection')
  if (typeof connection?.createSharedFetchHandler !== 'function') return
  const tracked = new AsyncLocalStorage()
  const encoder = new TextEncoder()
  let active

  ctx.on('session/created', session => {
    if (session?.id && !session.header?.origin) tracked.getStore()?.add(session.id)
  })

  const limits = async (request) => {
    await rt.load()
    const importer = serviceOf(ctx, 'deepseekChatImport')
    if (!importer || rt.readOnly?.() !== undefined) return Response.json({ available: false })
    const available = importer.limits(request.signal)
    const account = available.account ? await serviceOf(ctx, 'deepseekAccount')?.getState?.().catch(() => null) : null
    return Response.json({
      available: true,
      ...available,
      signedIn: account?.status === 'credential-stored',
      version: String(rt.config?.version ?? '0.4.0').slice(0, 64),
      workspaceId: rt.state.workspaceId,
      workspaces: (ctx.workspaceRegistry?.list?.() ?? [])
        .filter(workspace => workspace.kind !== 'worktree')
        .map(workspace => ({ id: workspace.id, name: workspace.title })),
    }, { headers: { 'cache-control': 'no-store' } })
  }

  const perform = source => async (request) => {
    await rt.load()
    if (!serviceOf(ctx, 'deepseekChatImport') || rt.readOnly?.() !== undefined) return refuse(request, 403)
    if (active) return refuse(request, 409)
    const url = new URL(request.url)
    const workspaceId = url.searchParams.get('workspaceId')
    const workspace = ctx.workspaceRegistry?.get?.(workspaceId)
    if (!workspace || workspace.kind === 'worktree') return refuse(request, 404)
    url.pathname = `${UPSTREAM}/${source}`
    const contentType = source === 'archive' ? 'application/octet-stream' : 'application/json'
    if (request.headers.get('content-type')?.split(';')[0] !== contentType) return refuse(request, 415)
    let body = request.body
    if (source === 'account') {
      const client = await request.json().catch(() => null)
      if (!client) return new Response(null, { status: 400 })
      body = JSON.stringify({ workspaceId, client })
    }

    if (active) return new Response(null, { status: 409 })
    const controller = new AbortController()
    active = controller
    const created = new Set()
    const signal = AbortSignal.any([request.signal, controller.signal])
    const finish = () => { if (active === controller) active = undefined }
    let response
    try {
      const forward = new Request(url, { method: 'POST', body, duplex: 'half', headers: { 'content-type': contentType }, signal })
      response = await tracked.run(created, () => connection.createSharedFetchHandler('/api').fetch(forward, connection.browserPeer))
    } catch {
      finish()
      return new Response(null, { status: signal.aborted ? 408 : 502 })
    }
    if (!response.ok || response.body === null) { finish(); return response }

    let open = true
    return new Response(new ReadableStream({
      async start(output) {
        const emit = line => { if (open) output.enqueue(encoder.encode(`${JSON.stringify(line)}\n`)) }
        let outcome
        try {
          await readChatImportStream(response.body, (line) => {
            if (line.type === 'outcome') outcome = line.outcome
            else emit(line)
          })
        } catch {
          outcome = { ok: false, error: { reason: 'interrupted' } }
        }
        try {
          const ids = outcome?.ok === true ? outcome.value.sessionIds : [...created]
          const adopted = await adoptSessions(ids, workspaceId)
          if (outcome) emit({ type: 'outcome', outcome, adopted })
        } catch {
          emit({ type: 'outcome', outcome: { ok: false, error: { reason: 'adoption-failed' } } })
        } finally {
          if (open) output.close()
          finish()
        }
      },
      cancel() { open = false; controller.abort() },
    }), { headers: HEADERS })
  }

  ctx.effect(() => {
    const routes = [
      connection.fetch.register({ path: `${PREFIX}/limits`, methods: ['GET'], requestBody: 'buffered', fetch: limits }),
      connection.fetch.register({ path: `${PREFIX}/archive`, methods: ['POST'], requestBody: 'streaming', fetch: perform('archive') }),
      connection.fetch.register({ path: `${PREFIX}/account`, methods: ['POST'], requestBody: 'buffered', fetch: perform('account') }),
    ]
    return async () => { active?.abort(); await Promise.all(routes.map(dispose => dispose())) }
  }, 'MoMo DeepSeek chat import')
}
