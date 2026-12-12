import { open } from 'node:fs/promises'
import { constants } from 'node:fs'
import { extname } from 'node:path'
import { createComfyService } from './service.js'
import { createSessionAdapter } from './sessions.js'
import { problem } from './workflows.js'

export const COMFYUI_API = '/api/momo-comfyui'
const MAX_BODY = 12 * 1024 * 1024
const output = { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] }
const PREVIEW = COMFYUI_API + '/preview'
const RASTER = new Map([['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.png', 'image/png'], ['.webp', 'image/webp'], ['.gif', 'image/gif']])

export function createComfyHandler(action) {
  return async (request, response, peer) => {
    const finish = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
      response.end(JSON.stringify(body))
    }
    if (peer?.principal?.kind !== 'owner') return finish(403, { error: 'This page is available to the MoMo desktop owner.' })
    if (request.method !== 'POST') return finish(405, { error: 'Use POST for ComfyUI actions.' })
    const origin = request.headers.origin
    const type = request.headers['content-type']?.split(';')[0].trim().toLowerCase()
    if ((origin && origin !== ('http://' + request.headers.host)) || type !== 'application/json') {
      return finish(403, { error: 'Open the ComfyUI page in MoMo Desktop.' })
    }
    if (Number(request.headers['content-length']) > MAX_BODY) return finish(413, { error: 'The ComfyUI request is too large.' })
    try {
      let length = 0
      const chunks = []
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        length += chunk.length
        if (length > MAX_BODY) return finish(413, { error: 'The ComfyUI request is too large.' })
        chunks.push(chunk)
      }
      let input
      try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
      catch { throw problem('Send a valid ComfyUI JSON action.') }
      const data = await action(input)
      return finish(200, { data })
    } catch (error) {
      const validStatus = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
      const known = validStatus || error?.comfyError || error?.code?.startsWith?.('comfyui/')
      return finish(validStatus ? error.status : known ? 502 : 500, { error: known ? error.message : 'MoMo could not complete the ComfyUI request.' })
    }
  }
}

function createTools(service, defineTool) {
  const one = (name, description, action, parameters = {}) => defineTool({
    name, description, parameters, output,
    async execute(args, exec) {
      try { return JSON.stringify(await service.modelAction(action, args, exec)) }
      catch (error) { return error?.status ? error.message : 'The ComfyUI workflow is unavailable in this conversation.' }
    },
  })
  const jobId = { type: 'string', required: true, description: 'The MoMo task ID returned by comfyui_run_workflow.' }
  return [
    one('comfyui_list_workflows', 'Find published ComfyUI workflows for an image task in this conversation. Match the requested workflow name and image roles. Search with short keywords or omit query to see all. Ask the person to resolve ambiguous workflows or missing required images.', 'list', {
      query: { type: 'string', description: 'Optional keywords in the workflow name or parameter labels, separated by spaces.' },
    }),
    one('comfyui_run_workflow', 'Run an authorized ComfyUI workflow after listing it. Match named image roles to the person’s instructions. Use only current-message images or authorized workspace paths. Ask if a mapping is unclear. Only set outputCount when the person explicitly asks for multiple images or a specific count. Prefer a native countParameter. With variationParameter, MoMo makes up to maxRuns separately billable submissions and returns jobs with distinct IDs. Never split an over-limit request into multiple calls. Track pending IDs with comfyui_task_status. Results return to this conversation and the Library.', 'run', {
      workflowId: { type: 'string', required: true },
      revision: { type: 'number', required: true },
      params: { type: 'object', additionalProperties: true, description: 'Only listed parameter names. For example, {"model_image":{"attachment":1},"product_image":{"attachment":2}} maps the first and second images in the current message.' },
      outputCount: { type: 'number', description: 'Explicitly requested count, within the native batch range or the published maxRuns limit. Omit for a single default run.' },
    }),
    one('comfyui_task_status', 'Check a ComfyUI task started in this conversation.', 'job', { jobId }),
    one('comfyui_cancel_task', 'Cancel a ComfyUI task from this conversation when the person asks to stop it.', 'cancel', { jobId }),
  ]
}

export function mountComfyIntegration(ctx, { dir, invokeRuntime, defineTool }) {
  let botRuntime
  let unregister
  let service
  const bots = ctx.get('dsBotPlugins')
  const scoped = new Map()
  const session = createSessionAdapter(() => botRuntime, () => bots.readOnlyStatus())
  const syncAgent = agent => {
    if (!agent) return
    const source = session.projectSource(agent)
    const eligible = source && service?.hasWorkflow(source)
    if (eligible && !scoped.has(agent)) {
      const tools = agent.ctx?.get?.('tools')
      if (!tools?.register) return
      const releases = []
      try {
        for (const tool of createTools(service, defineTool)) releases.push(tools.register(tool))
        scoped.set(agent, releases)
      } catch { for (const release of releases.reverse()) release() }
    } else if (!eligible && scoped.has(agent)) {
      for (const release of scoped.get(agent).reverse()) release()
      scoped.delete(agent)
    }
  }
  const syncAll = () => {
    for (const agent of new Set([...scoped.keys(), ...(ctx.get('agents')?.list?.() ?? [])])) syncAgent(agent)
  }
  function setToolsEnabled(on) {
    if (on && !unregister) {
      unregister = bots.registerPlugin({
        id: 'momo-comfyui-local', name: 'ComfyUI', description: 'Run published local ComfyUI workflows.', category: 'tools', toolPrefixes: ['comfyui_'],
        mount(host) {
          botRuntime = host.rt
          try {
            for (const tool of createTools(service, defineTool)) host.registerTool(tool)
            syncAll()
          } catch (error) {
            botRuntime = undefined
            throw error
          }
          return { dispose() { botRuntime = undefined; syncAll() } }
        },
      })
    } else if (!on && unregister) {
      botRuntime = undefined
      unregister()
      unregister = undefined
      syncAll()
    }
  }
  service = createComfyService({ dir, invokeRuntime, session, setToolsEnabled: on => queueMicrotask(() => setToolsEnabled(on)) })
  const offNew = ctx.on('agent/created', ({ agent }) => syncAgent(agent))
  const offGone = ctx.on('agent/disposed', ({ agent }) => {
    for (const release of scoped.get(agent) ?? []) release()
    scoped.delete(agent)
  })
  const offStep = ctx.on('agent/pre-step', (payload, next) => { syncAgent(payload.agent); return next() })
  const action = async body => {
    const data = await service.adminAction(body)
    if (['enable', 'disable', 'publish', 'unpublish', 'configure', 'import', 'disconnect', 'connect', 'detectExternal'].includes(body?.action)) syncAll()
    return data
  }
  const offRoute = ctx.get('webServer').register({ kind: 'exact', path: COMFYUI_API, handler: createComfyHandler(action) })
  const offPreview = ctx.get('webServer').register({
    kind: 'prefix', path: PREVIEW,
    async resource(request, peer) {
      if (peer?.principal?.kind !== 'owner') return new Response(null, { status: 403 })
      const id = /^([0-9a-f-]{36})\/(\d{1,4})$/u.exec(new URL(request.url).pathname.slice(PREVIEW.length + 1))
      if (!id) return new Response(null, { status: 404 })
      let file
      try {
        const path = await service.preview(id[1], id[2])
        const type = RASTER.get(extname(path).toLowerCase())
        file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
        const stat = await file.stat()
        if (!type || !stat.isFile() || stat.size > 8 * 1024 * 1024) return new Response(null, { status: 404 })
        const bytes = Buffer.alloc(stat.size)
        const { bytesRead } = await file.read(bytes)
        if (bytesRead !== stat.size) return new Response(null, { status: 404 })
        return new Response(request.method === 'HEAD' ? null : bytes, { headers: { 'content-type': type, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' } })
      } catch { return new Response(null, { status: 404 }) }
      finally { await file?.close().catch(() => {}) }
    },
  })
  return async () => {
    offRoute(); offPreview(); offNew?.(); offGone?.(); offStep?.()
    await service.close()
  }
}
