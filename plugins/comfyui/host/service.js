import { randomUUID } from 'node:crypto'
import { createComfyRunner, normalizeComfyAddress } from './runner.js'
import { openComfyStore } from './store.js'
import { createComfyJobs } from './jobs.js'
import {
  canUse, checkBindings, checkGraph, checkLocalNodes, cleanAccess, digest, graphFields, isRecord,
  matchingWorkflows, problem, publishingLimit, requestedRuns, suggestBindings, workflowView,
} from './workflows.js'

const EMPTY_ACCESS = { projectIds: [], botIds: [], roomIds: [] }
const RUNTIME_ACTIONS = new Set(['status', 'setupCli', 'cancel', 'installManaged', 'startManaged', 'stopManaged', 'repairManaged', 'removeManaged', 'checkManaged', 'rollbackManaged', 'addModelDirectory', 'removeModelDirectory'])
const title = value => typeof value === 'string' ? value.trim().slice(0, 120) : ''
const missing = name => problem(`The selected ${name} is no longer available.`, 404)
const reconnectRequired = () => problem('Reconnect this ComfyUI instance before using its workflows.', 409)
const validInstanceId = id => typeof id === 'string' && id.length <= 64
const workflowName = path => path.split(/[/\\]/u).at(-1).replace(/\.json$/i, '')
const PREVIEW_IMAGE = /\.(?:png|jpe?g|webp|gif)$/i
const DEFAULT_EXTERNAL_URLS = [8188, 8000].flatMap(port => [`http://127.0.0.1:${port}`, `http://[::1]:${port}`])
const MAX_EXTERNAL_PROBES = 16
const EXTERNAL_PROBE = { timeout: 2000, limit: 128 * 1024 }

function instanceInfo(stats) {
  return { version: stats.version, device: stats.devices?.map(device => device.type || device.name).filter(Boolean).join(', ') || '' }
}

function instanceRecord({ id, url, label, stats, kind, user }) {
  return { id, url, label, kind, ...(user ? { user } : {}), ...instanceInfo(stats) }
}

function localAddresses(values) {
  return (Array.isArray(values) ? values : []).slice(0, MAX_EXTERNAL_PROBES).flatMap(value => {
    try { return [normalizeComfyAddress(value)] } catch { return [] }
  })
}

function externalTargets(instances, hints) {
  const managed = new Set(localAddresses(hints.managedUrls))
  const saved = new Map()
  for (const instance of instances) {
    if (instance.kind !== 'external') continue
    const { url, user = '' } = instance
    if (!saved.has(url)) saved.set(url, [])
    saved.get(url).push({ url, user })
  }
  const groups = [...new Set([...DEFAULT_EXTERNAL_URLS, ...localAddresses(hints.urls), ...saved.keys()])]
    .filter(url => !managed.has(url)).slice(0, MAX_EXTERNAL_PROBES)
    .map(url => saved.get(url) ?? [{ url, user: '' }])
  // Check a distinct address before spending a probe on another user of the same server.
  return [...groups.map(group => group[0]), ...groups.flatMap(group => group.slice(1))].slice(0, MAX_EXTERNAL_PROBES)
}

export function createComfyService({ dir, invokeRuntime, setToolsEnabled = () => {}, session, runner = createComfyRunner(), pollMs = 2000 }) {
  const store = openComfyStore(dir)
  let enabled = store.get('settings', 'plugin')?.enabled === true
  let closed = false
  let jobs = null
  let timer = null
  let externalDetection
  let managedGeneration
  let importQueue = Promise.resolve()
  const assertEnabled = () => { if (!enabled || closed || !jobs) throw problem('Enable the ComfyUI plugin first.', 403) }
  const byId = (what, id) => {
    if (!validInstanceId(id)) throw missing(what)
    const result = store.get(what === 'workflow' ? 'workflows' : 'instances', id)
    if (!result) throw missing(what)
    return result
  }
  const selectedWorkflow = body => {
    const flow = byId('workflow', body.workflowId)
    if (body.revision !== undefined && flow.revision !== body.revision) throw problem('The workflow changed. Review the current version and try again.', 409)
    return flow
  }
  const available = (workflow, source) => {
    if (!canUse(workflow, source)) return false
    const instance = store.get('instances', workflow.instanceId)
    return instance && !instance.disconnected
  }
  const authorized = (job, source) => {
    const workflow = store.get('workflows', job.workflowId)
    return enabled && workflow?.revision === job.revision && canUse(workflow, source) && session.authorized(source)
  }
  const getInstance = async (id, { start = false } = {}) => {
    if (id !== 'managed') {
      const instance = byId('instance', id)
      if (instance.disconnected) throw reconnectRequired()
      return instance
    }
    let { managed } = await invokeRuntime('status', {})
    if (start && managed.state !== 'running') ({ managed } = await invokeRuntime('startManaged', {}))
    if (!managed?.address || managed.state !== 'running') {
      const error = problem('Start the MoMo-managed ComfyUI instance and try again.', 409)
      if (!start && !managed?.address) error.code = 'comfyui/managed_stopped'
      throw error
    }
    const instance = byId('instance', id)
    return { ...instance, url: normalizeComfyAddress(managed.address), generation: managed.generation }
  }
  async function syncManaged(runtime) {
    const { address, generation, state, version } = runtime?.managed ?? {}
    if (!address || state !== 'running') return
    const url = normalizeComfyAddress(address)
    const known = store.get('instances', 'managed')
    // The runtime reports the package release, while /system_stats reports the engine version.
    if (known?.url === url && (generation ? managedGeneration === generation : known.version === version)) return
    const stats = await runner.stats(url)
    const { managed } = await invokeRuntime('status', {})
    if (managed?.state !== 'running' || managed.address !== address || managed.generation !== generation) return
    await session.assertWritable()
    assertEnabled()
    store.put('instances', instanceRecord({ id: 'managed', url, label: 'MoMo ComfyUI', stats, kind: 'managed' }))
    managedGeneration = generation
  }
  const enableJobs = () => {
    jobs = createComfyJobs({
      dir, store, runner, getInstance, cliCommand: () => invokeRuntime('cliCommand', {}), authorize: authorized,
      rootsFor: session.rootsFor, deliver: session.deliver,
    })
    jobs.recover()
    timer = setInterval(() => { void jobs?.tick().catch(() => {}) }, pollMs)
    timer.unref?.()
  }
  const disableJobs = async () => {
    clearInterval(timer)
    const current = jobs
    jobs = null
    await current?.close()
  }
  if (enabled) { enableJobs(); setToolsEnabled(true) }
  let toggleQueue = Promise.resolve()
  const toggle = value => {
    const operation = toggleQueue.then(async () => {
      if (closed) throw problem('The ComfyUI plugin is closing.', 503)
      if (enabled === value) return
      store.put('settings', { id: 'plugin', enabled: value })
      enabled = value
      if (value) { enableJobs(); setToolsEnabled(true) }
      else { setToolsEnabled(false); await disableJobs() }
    })
    toggleQueue = operation.catch(() => {})
    return operation
  }
  const renderStatus = async () => {
    const runtime = await invokeRuntime('status', {})
    if (enabled) await syncManaged(runtime).catch(() => {})
    return {
      enabled, instances: store.list('instances').filter(item => !item.disconnected),
      workflows: store.list('workflows').map(workflow => {
        const view = workflowView(workflow)
        if (!enabled || !workflow.lastTrial) return view
        const trial = store.get('jobs', workflow.lastTrial.id)
        if (!trial || trial.revision !== workflow.revision) return view
        view.lastTrial = { id: trial.id, status: trial.status, error: trial.error, progress: trial.progress }
        if (trial.status !== 'succeeded') return view
        const image = trial?.outputs?.find(item => item.bytes <= 8 * 1024 * 1024 && PREVIEW_IMAGE.test(item.name))
        return image ? { ...view, previewUrl: `/api/momo-comfyui/preview/${trial.id}/${image.id}` } : view
      }),
      runtime, subjects: enabled ? await session.subjects() : { projects: [], bots: [], rooms: [] },
    }
  }
  function knownExternal({ url, user }) {
    return store.list('instances').find(instance => instance.kind === 'external' && instance.url === url && (instance.user ?? '') === user)
  }
  function saveExternal({ url, user, label }, stats, beforeProbe, existing = knownExternal({ url, user })) {
    // A new probe may reconnect a saved instance. An older probe must respect a later disconnect.
    if (existing?.disconnected && !beforeProbe.some(item => item.id === existing.id && item.disconnected)) throw reconnectRequired()
    return store.put('instances', instanceRecord({ id: existing?.id ?? randomUUID(), url, label: title(label) || existing?.label || 'ComfyUI Desktop', stats, kind: 'external', user }))
  }
  async function connect(body) {
    const url = normalizeComfyAddress(body.url)
    const user = title(body.user)
    if (user && !/^[a-zA-Z0-9._-]{1,96}$/.test(user)) throw problem('Invalid ComfyUI user ID.')
    const beforeProbe = store.list('instances')
    const stats = await runner.stats({ url, user })
    await session.assertWritable()
    assertEnabled()
    return saveExternal({ url, user, label: body.label }, stats, beforeProbe)
  }
  async function detectExternal() {
    const beforeProbe = store.list('instances')
    const hints = await invokeRuntime('externalCandidates', {}).catch(() => {
      throw problem('Automatic detection is unavailable. Try again or enter the ComfyUI address.', 503)
    })
    assertEnabled()
    const targets = externalTargets(beforeProbe, hints ?? {})
    const checked = await Promise.all(targets.map(async target => {
      try { return { target, stats: await runner.stats(target, EXTERNAL_PROBE) } }
      catch { return null }
    }))
    assertEnabled()
    await session.assertWritable()
    assertEnabled()
    const found = checked.filter(Boolean).map(({ target, stats }) => ({
      target, stats, existing: knownExternal(target),
    }))
    if (!found.length) return { status: 'none' }
    if (found.length === 1) {
      const { target, stats, existing } = found[0]
      const instance = saveExternal(target, stats, beforeProbe, existing)
      return { status: existing && !existing.disconnected ? 'already_connected' : 'connected', instance }
    }
    return {
      status: 'choose',
      candidates: found.map(({ target: { url, user }, stats, existing }) => ({
        url, ...(user ? { user } : {}), label: existing?.label ?? 'ComfyUI Desktop', ...instanceInfo(stats),
        connected: Boolean(existing && !existing.disconnected),
      })),
    }
  }
  async function importOne(instance, { graph, name, sourcePath, workflowId, revision, newOnly = false }, catalog) {
    checkGraph(graph)
    const hash = digest(graph)
    const existing = workflowId ? selectedWorkflow({ workflowId, revision }) : sourcePath && store.bySource(instance.id, sourcePath)
    const canvas = Array.isArray(graph.nodes)
    if (workflowId && canvas) throw problem('Export and select the API JSON for this workflow.')
    if (existing && newOnly) return workflowView(existing)
    if (existing && revision !== undefined && revision !== existing.revision) throw problem('This workflow changed while importing. Try importing again.', 409)
    const sameSource = existing?.graphHash === hash
    let apiGraph = graph
    let compileError
    // An explicit source refresh includes the revision and must replace any API override.
    if (canvas && sameSource && revision === undefined) apiGraph = existing.apiGraph
    else if (canvas) {
      try { apiGraph = await runner.compile({ address: instance, cli: await invokeRuntime('cliCommand', {}), graph }) }
      catch (error) {
        apiGraph = null
        compileError = typeof error?.message === 'string' ? error.message.slice(0, 500) : 'Export this workflow in API format using the official editor.'
      }
    }
    await session.assertWritable()
    assertEnabled()
    if (byId('instance', instance.id).disconnected) throw missing('instance')
    const current = existing ? byId('workflow', existing.id) : sourcePath && store.bySource(instance.id, sourcePath)
    if (current && newOnly) return workflowView(current)
    if (current && current.revision !== existing?.revision) throw problem('This workflow changed while importing. Try importing again.', 409)
    if (!apiGraph && current?.apiGraph) throw problem(compileError)
    if (current && (workflowId || sameSource) && (canvas ? digest(apiGraph ?? null) : hash) === digest(current.apiGraph ?? null)) {
      if (!catalog || !current.apiGraph) return workflowView(current)
      // A node update can expose upload inputs even when the saved graph is identical.
      const fields = graphFields(current.apiGraph, catalog)
      if (digest(fields) === digest(current.fields)) return workflowView(current)
      return workflowView(store.put('workflows', { ...current, fields }))
    }
    const fields = apiGraph ? graphFields(apiGraph, catalog ?? {}) : []
    const automatic = !current || current.inputsAutomatic === true || !current.apiGraph
    const bindings = automatic ? suggestBindings(apiGraph, fields) : current.bindings.flatMap(binding => {
      try { return checkBindings([binding], fields, current.bindings) } catch { return [] }
    })
    const record = {
      id: existing?.id ?? randomUUID(), name: title(name) || existing?.name || workflowName(sourcePath ?? 'ComfyUI workflow'),
      instanceId: instance.id, sourcePath: existing?.sourcePath ?? sourcePath ?? null,
      revision: (existing?.revision ?? 0) + 1, graph: workflowId ? existing.graph : graph,
      graphHash: workflowId ? existing.graphHash : hash, apiGraph, fields, bindings, inputsAutomatic: automatic,
      compileError: compileError ?? null, published: false, lastTrial: null, access: current?.access ?? EMPTY_ACCESS,
    }
    return workflowView(store.put('workflows', record))
  }
  async function importWorkflows(body) {
    assertEnabled()
    const newOnly = body.action === 'addWorkflows'
    if (newOnly && !Array.isArray(body.paths)) throw problem('Select up to 24 workflows to import.')
    const existing = body.workflowId ? selectedWorkflow(body) : null
    const instance = await getInstance(existing?.instanceId ?? body.instanceId, { start: true })
    if (Array.isArray(body.paths)) {
      if (!body.paths.length || body.paths.length > 24 || body.paths.some(path => typeof path !== 'string')) throw problem('Select up to 24 workflows to import.')
      const selected = await runner.listWorkflows(instance)
      const paths = new Set(selected.map(item => item.path))
      if (!newOnly && body.paths.some(path => !paths.has(path))) throw missing('workflow file')
      const catalog = await runner.catalog(instance).catch(() => null)
      const added = []
      const failed = []
      for (const path of new Set(body.paths)) {
        assertEnabled()
        try {
          if (!paths.has(path)) throw missing('workflow file')
          const graph = await runner.readWorkflow(instance, path)
          added.push(await importOne(instance, { graph, sourcePath: path, newOnly, revision: body.revision }, catalog))
        } catch (error) {
          if (!newOnly || error?.status === 403) throw error
          failed.push({ path, error: error?.status || error?.comfyError ? error.message : 'Could not read this workflow JSON file.' })
        }
      }
      return newOnly ? { added, failed } : added
    }
    const catalog = await runner.catalog(instance).catch(() => null)
    return [await importOne(instance, { graph: body.graph, name: body.name, workflowId: body.workflowId, revision: body.revision }, catalog)]
  }
  async function ensureApi(workflow) {
    if (workflow.apiGraph) return workflow
    const instance = await getInstance(workflow.instanceId, { start: true })
    const cli = await invokeRuntime('cliCommand', {})
    const [apiGraph, catalog] = await Promise.all([runner.compile({ address: instance, cli, graph: workflow.graph }), runner.catalog(instance)])
    checkGraph(apiGraph)
    checkLocalNodes(apiGraph, catalog)
    assertEnabled()
    const current = byId('workflow', workflow.id)
    if (current.revision !== workflow.revision) throw problem('The workflow changed during conversion. Try again.', 409)
    const fields = graphFields(apiGraph, catalog)
    return store.put('workflows', { ...current, apiGraph, fields, bindings: suggestBindings(apiGraph, fields), inputsAutomatic: true, compileError: null })
  }
  async function adminAction(body) {
    if (!isRecord(body)) throw problem('Send a ComfyUI action.')
    if (body.action === 'status') return renderStatus()
    if (body.action === 'enable' || body.action === 'disable') {
      await session.assertWritable()
      await toggle(body.action === 'enable')
      return renderStatus()
    }
    assertEnabled()
    await session.assertWritable()
    switch (body.action) {
      case 'connect': return connect(body)
      case 'detectExternal':
        externalDetection ??= detectExternal().finally(() => { externalDetection = undefined })
        return externalDetection
      case 'test': {
        const instance = await getInstance(body.instanceId)
        const stats = await runner.stats(instance)
        await session.assertWritable()
        assertEnabled()
        const current = byId('instance', body.instanceId)
        if (current.disconnected || current.url !== instance.url || current.user !== instance.user) throw reconnectRequired()
        return store.put('instances', instanceRecord({ ...current, stats }))
      }
      case 'disconnect': {
        const instance = byId('instance', body.instanceId)
        if (instance.kind !== 'external') throw problem('Manage this instance under the runtime controls.')
        store.put('instances', { ...instance, disconnected: true })
        return true
      }
      case 'discover': return runner.listWorkflows(await getInstance(body.instanceId, { start: body.start !== false }))
      case 'addWorkflows':
      case 'import': {
        // Adding a canvas and refreshing its source must observe the same saved revision.
        const operation = importQueue.then(() => importWorkflows(body))
        importQueue = operation.then(() => {}, () => {})
        return operation
      }
      case 'compile': return workflowView(await ensureApi(selectedWorkflow(body)))
      case 'suggest': {
        const workflow = await ensureApi(selectedWorkflow(body))
        const instance = await getInstance(workflow.instanceId, { start: true })
        const fields = graphFields(workflow.apiGraph, await runner.catalog(instance))
        assertEnabled()
        const current = selectedWorkflow({ workflowId: workflow.id, revision: workflow.revision })
        store.put('workflows', { ...current, fields })
        return { fields, bindings: suggestBindings(workflow.apiGraph, fields) }
      }
      case 'configure': {
        const prepared = await ensureApi(selectedWorkflow(body))
        const workflow = selectedWorkflow({ workflowId: prepared.id, revision: prepared.revision })
        const bindings = checkBindings(body.bindings, workflow.fields, workflow.bindings)
        if (digest(bindings) === digest(workflow.bindings)) return workflowView(workflow)
        return workflowView(store.put('workflows', { ...workflow, bindings, inputsAutomatic: false, revision: workflow.revision + 1, published: false, maxRuns: 1, lastTrial: null }))
      }
      case 'publish': {
        const subjects = await session.subjects()
        assertEnabled()
        const workflow = selectedWorkflow(body)
        if (workflow.lastTrial?.status !== 'succeeded') throw problem('Run a successful trial of this workflow version before publishing it.', 409)
        const access = cleanAccess(body.access, subjects)
        if (!Object.values(access).some(ids => ids.length)) throw problem('Select at least one Agent or Bot.')
        if (access.roomIds.length && !access.botIds.length) throw problem('Select the Bots that can run this workflow in the selected groups.')
        if (subjects.rooms.some(room => access.roomIds.includes(room.id) && Array.isArray(room.members) && !room.members.some(id => access.botIds.includes(id)))) {
          throw problem('Select at least one member Bot for each selected group.')
        }
        const maxRuns = publishingLimit(workflow, body.maxRuns)
        return workflowView(store.put('workflows', { ...workflow, access, maxRuns, published: true }))
      }
      case 'unpublish': {
        const workflow = selectedWorkflow(body)
        return workflowView(store.put('workflows', { ...workflow, published: false, maxRuns: 1 }))
      }
      case 'trial': {
        const workflow = await ensureApi(selectedWorkflow(body))
        await invokeRuntime('cliCommand', {})
        assertEnabled()
        const current = selectedWorkflow({ workflowId: workflow.id, revision: workflow.revision })
        return jobs.start(current, [body.params], { trial: true, requestId: body.requestId })[0]
      }
      case 'jobs': return jobs.list()
      case 'cancel': return jobs.cancel(body.jobId)
      case 'retryDelivery': return jobs.retry(body.jobId)
      case 'openOutput': return invokeRuntime('openOutput', { path: await jobs.file(body.jobId, body.outputId) })
      case 'openEditor': return invokeRuntime('openEditor', { url: (await getInstance(body.instanceId)).url })
      case 'runtime': {
        if (!RUNTIME_ACTIONS.has(body.operation)) throw problem('Unknown ComfyUI runtime operation.')
        const result = await invokeRuntime(body.operation, {
          source: body.source === 'archive' ? 'archive' : 'download',
          ...(body.operation === 'removeModelDirectory' ? { id: body.id } : {}),
        })
        if (body.operation === 'removeManaged') store.delete('instances', 'managed')
        else await syncManaged(result).catch(() => {})
        return result
      }
      default: throw problem('Unknown ComfyUI action.', 404)
    }
  }
  async function modelAction(action, body, exec) {
    assertEnabled()
    await session.assertWritable()
    const source = session.fromExecution(exec)
    if (!source || !session.authorized(source)) throw problem('ComfyUI is unavailable in this conversation.', 403)
    switch (action) {
      case 'list': return matchingWorkflows(store.list('workflows').filter(item => available(item, source)), body.query)
      case 'run': {
        const workflow = byId('workflow', body.workflowId)
        if (!available(workflow, source) || workflow.revision !== body.revision) throw problem('Use the latest published version of an available workflow.', 403)
        session.assertCanRun?.(exec)
        const boundary = source.seq ?? exec.agent?.session?.seq
        const tasks = jobs.start(workflow, requestedRuns(workflow, body), {
          source, requestId: exec.callId,
          attachment: session.attachmentFrom ? index => session.attachmentFrom(exec, index, boundary) : undefined,
        })
        const results = await Promise.all(tasks.map(task => jobs.waitFor(task.id, source, exec.signal)))
        return results.length === 1 ? results[0] : { jobs: results }
      }
      case 'job': return jobs.get(body.jobId, source)
      case 'cancel': return jobs.cancel(body.jobId, source)
      default: throw problem('Unknown ComfyUI action.', 404)
    }
  }
  return {
    adminAction, modelAction,
    async preview(jobId, outputId) {
      assertEnabled()
      const job = store.get('jobs', jobId)
      if (!job?.trial || job.status !== 'succeeded' || !job.outputs?.some(item => item.id === outputId && PREVIEW_IMAGE.test(item.name))) throw missing('preview')
      return jobs.file(jobId, outputId)
    },
    hasWorkflow: source => enabled && session.authorized(source) && store.list('workflows').some(flow => available(flow, source)),
    async close() {
      closed = true
      await Promise.all([toggleQueue, importQueue])
      setToolsEnabled(false)
      await disableJobs()
      store.close()
    },
  }
}
