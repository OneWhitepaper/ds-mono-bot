import { randomUUID } from 'node:crypto'
import { cleanText } from './canvas-chat.js'
import { createComfyRunner, normalizeComfyAddress, workflowPath } from './runner.js'
import { openComfyStore } from './store.js'
import { createComfyJobs } from './jobs.js'
import { savedWorkflowStructure } from './saved-workflow.js'
import {
  canUse, checkBindings, checkGraph, checkLocalNodes, cleanAccess, digest, graphFields, instanceKind, isRecord,
  matchingWorkflows, problem, publishingLimit, requestedRuns, suggestBindings, workflowView,
} from './workflows.js'

const EMPTY_ACCESS = { projectIds: [], botIds: [], roomIds: [] }
const RUNTIME_ACTIONS = new Set(['status', 'setupCli', 'cancel', 'installManaged', 'installManagedDefault', 'startManaged', 'stopManaged', 'repairManaged', 'removeManaged', 'checkManaged', 'rollbackManaged', 'addModelDirectory', 'removeModelDirectory'])
const title = value => typeof value === 'string' ? value.trim().slice(0, 120) : ''
const missing = name => problem(`The selected ${name} is no longer available.`, 404)
const reconnectRequired = () => problem('Reconnect this ComfyUI instance before using its workflows.', 409)
const validInstanceId = id => typeof id === 'string' && id.length <= 64
const workflowName = path => path.split(/[/\\]/u).at(-1).replace(/\.json$/i, '')
const nameKey = value => value.normalize('NFKC').toLowerCase()
const PREVIEW_IMAGE = /\.(?:png|jpe?g|webp|gif)$/i
const DEFAULT_EXTERNAL_URLS = [8188, 8000].flatMap(port => [`http://127.0.0.1:${port}`, `http://[::1]:${port}`])
const MAX_EXTERNAL_PROBES = 16
const EXTERNAL_PROBE = { timeout: 2000, limit: 128 * 1024 }
const CATALOG_PAGE_SIZE = 50
const BUILTIN = { instance: 'managed', label: 'MoMo built-in ComfyUI' }

function checkInstanceFilter(value) {
  if (value !== undefined && value !== 'managed' && value !== 'external') throw problem('Choose managed or external ComfyUI.')
}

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

export function createComfyService({ dir, invokeRuntime, setToolsEnabled = () => {}, session, canvasChat, runner = createComfyRunner(), pollMs = 2000 }) {
  const store = openComfyStore(dir)
  let enabled = store.get('settings', 'plugin')?.enabled === true
  let closed = false
  let jobs = null
  let timer = null
  let externalDetection
  let managedGeneration
  let importQueue = Promise.resolve()
  let canvasRequest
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
    let runtime = await invokeRuntime('status', {})
    if (start && runtime.managed?.state !== 'running') runtime = await invokeRuntime('startManaged', {})
    const instance = await syncManaged(runtime)
    if (!instance) {
      const error = problem('Start the MoMo-managed ComfyUI instance and try again.', 409)
      if (!start && !runtime.managed?.address) error.code = 'comfyui/managed_stopped'
      throw error
    }
    return instance
  }
  async function syncManaged(runtime, { probe = false } = {}) {
    const { address, generation, state, version } = runtime?.managed ?? {}
    if (!address || state !== 'running') return
    const url = normalizeComfyAddress(address)
    const known = store.get('instances', 'managed')
    // The runtime reports the package release, while /system_stats reports the engine version.
    if (!probe && known?.url === url && (generation ? managedGeneration === generation : known.version === version)) return { ...known, generation }
    const stats = await runner.stats(url)
    const { managed } = await invokeRuntime('status', {})
    if (managed?.state !== 'running' || managed.address !== address || managed.generation !== generation) return
    await session.assertWritable()
    assertEnabled()
    const record = instanceRecord({ id: 'managed', url, label: 'MoMo ComfyUI', stats, kind: 'managed' })
    if (!known || record.url !== known.url || record.version !== known.version || record.device !== known.device) {
      store.put('instances', record)
    }
    managedGeneration = generation
    return { ...record, generation }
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
      else {
        canvasRequest?.abort()
        setToolsEnabled(false)
        await disableJobs()
      }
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
  async function editorTarget(id) {
    const instance = await getInstance(id, { start: true })
    if (id !== 'managed') await runner.stats(instance, EXTERNAL_PROBE)
    assertEnabled()
    const known = byId('instance', id)
    if (known.disconnected || known.url !== instance.url || known.user !== instance.user) throw reconnectRequired()
    return { instanceId: id, kind: known.kind, url: instance.url, user: known.user, generation: instance.generation }
  }
  async function closeEditor(instanceId) {
    await invokeRuntime('invalidateEditor', { instanceId }).catch(() => {})
  }
  async function handoff({ instanceId, workflowPath: path }) {
    if (path != null && !workflowPath(path)) throw problem('Select a saved ComfyUI JSON workflow.')
    const instance = await getInstance(instanceId)
    const selected = path ? store.bySource(instanceId, path) : null
    let currentStatus = null
    if (path && !selected) currentStatus = 'unregistered'
    else if (selected && !selected.published) currentStatus = 'unpublished'
    else if (selected) {
      try {
        const saved = await runner.readWorkflow(instance, selected.sourcePath)
        currentStatus = digest(saved) === selected.graphHash ? 'ready' : 'changed'
      } catch {
        currentStatus = 'unverified'
      }
    }
    const candidates = await session.handoffDestinations()
    await session.assertWritable()
    assertEnabled()
    const known = byId('instance', instanceId)
    if (known.disconnected || known.url !== instance.url || known.user !== instance.user) throw reconnectRequired()
    if (selected && store.get('workflows', selected.id)?.revision !== selected.revision) currentStatus = 'changed'
    const used = new Set()
    const workflows = store.list('workflows').flatMap(workflow => {
      if (workflow.instanceId !== instanceId || !workflow.published) return []
      if (path && workflow.sourcePath === path && currentStatus !== 'ready') return []
      const destinationIds = candidates.filter(({ source }) => session.handoffAuthorized(source) && canUse(workflow, source))
        .map(({ id }) => id)
      destinationIds.forEach(id => used.add(id))
      const { id, name, sourcePath, revision } = workflow
      return [{ id, name, sourcePath, revision, published: true, destinationIds }]
    })
    const destinations = candidates.flatMap(({ source, ...destination }) => {
      if (!used.has(destination.id)) return []
      return [{
        id: destination.id, kind: destination.kind, label: destination.label,
        ...(destination.sessionId ? { sessionId: destination.sessionId } : {}),
        ...(destination.description ? { description: destination.description } : {}),
      }]
    })
    const availableWorkflows = workflows.filter(workflow => workflow.destinationIds.length > 0)
    if (selected && currentStatus === 'ready' && !availableWorkflows.some(workflow => workflow.id === selected.id)) currentStatus = 'unavailable'
    return { currentStatus, workflows: availableWorkflows, destinations }
  }
  async function canvasAction(body, signal) {
    if (!canvasChat) throw problem('The workflow agent could not complete the request. Try again.', 503)
    if (body.action === 'canvasTargets') {
      await getInstance(body.instanceId)
      const targets = await canvasChat.targets()
      await session.assertWritable()
      assertEnabled()
      return targets
    }
    if (canvasRequest) throw problem('The workflow agent is still answering.', 409)
    const request = new AbortController()
    canvasRequest = request
    const bounded = signal ? AbortSignal.any([signal, request.signal]) : request.signal
    try {
      const instance = await getInstance(body.instanceId)
      bounded.throwIfAborted()
      assertEnabled()
      const result = await canvasChat.ask(body, bounded)
      await session.assertWritable()
      assertEnabled()
      const current = await getInstance(body.instanceId)
      if (current.url !== instance.url || current.user !== instance.user || current.generation !== instance.generation) {
        throw reconnectRequired()
      }
      bounded.throwIfAborted()
      return result
    } finally {
      canvasRequest = undefined
    }
  }
  async function adminAction(body, signal) {
    if (!isRecord(body)) throw problem('Send a ComfyUI action.')
    if (body.action === 'status') return renderStatus()
    if (body.action === 'install') {
      await session.assertWritable()
      await invokeRuntime('installManagedDefault', {})
      await toggle(true)
      return renderStatus()
    }
    if (body.action === 'enable' || body.action === 'disable') {
      await session.assertWritable()
      await toggle(body.action === 'enable')
      if (body.action === 'disable') await closeEditor()
      return renderStatus()
    }
    assertEnabled()
    await session.assertWritable()
    switch (body.action) {
      case 'canvasChat':
      case 'canvasTargets': return canvasAction(body, signal)
      case 'handoff': return handoff(body)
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
        await closeEditor(instance.id)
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
      case 'editorTarget': return editorTarget(body.instanceId)
      case 'openEditor': return invokeRuntime('openEditor', { url: (await getInstance(body.instanceId)).url })
      case 'runtime': {
        if (!RUNTIME_ACTIONS.has(body.operation)) throw problem('Unknown ComfyUI runtime operation.')
        const result = await invokeRuntime(body.operation, {
          source: body.source === 'archive' ? 'archive' : 'download',
          ...(body.operation === 'removeModelDirectory' ? { id: body.id } : {}),
        })
        if (body.operation === 'removeManaged') store.delete('instances', 'managed')
        else await syncManaged(result).catch(() => {})
        if (['stopManaged', 'removeManaged', 'rollbackManaged'].includes(body.operation)) await closeEditor('managed')
        return result
      }
      default: throw problem('Unknown ComfyUI action.', 404)
    }
  }
  function builtinAccess(source) {
    const flows = store.list('workflows').filter(flow => flow.instanceId === 'managed')
    const hidden = new Set()
    const published = []
    for (const flow of flows) {
      if (available(flow, source)) {
        published.push({ id: flow.id, name: flow.name, revision: flow.revision })
      } else if (flow.sourcePath && (flow.published || Object.values(flow.access ?? {}).some(ids => ids.length))) {
        // A saved file can outlive both its publication and the conversation's access.
        hidden.add(flow.sourcePath)
      }
    }
    return { hidden, published }
  }

  const nameOf = value => cleanText(session, value, 240)?.trim()

  function builtinFiles(files, hidden) {
    return files?.flatMap(({ path }) => {
      if (!workflowPath(path) || hidden.has(path)) return []
      const name = nameOf(workflowName(path))
      return name ? [{ path, name }] : []
    })
  }

  function builtinCatalog({ hidden, published }, files, active, query, offset) {
    const terms = nameKey(query).split(/\s+/u).filter(Boolean)
    const names = builtinFiles(files, hidden)?.map(file => file.name).filter(name => {
      const key = nameKey(name)
      return terms.every(term => key.includes(term))
    })
    let activeWorkflow = null
    if (active && (active.path == null || workflowPath(active.path)) && !hidden.has(active.path)) {
      const name = nameOf(active.name) || (workflowPath(active.path) && nameOf(workflowName(active.path)))
      if (name) activeWorkflow = {
        name, modified: active.modified === true, temporary: active.temporary === true,
        nodeCount: Number.isSafeInteger(active.nodeCount) && active.nodeCount >= 0 ? active.nodeCount : undefined,
      }
    }
    const editorStatus = activeWorkflow ? 'read'
      : ['editor_not_open', 'editor_loading'].includes(active?.status) ? active.status : 'unavailable'
    const end = offset + CATALOG_PAGE_SIZE
    return {
      editorStatus,
      activeWorkflow,
      savedWorkflows: names ? { total: names.length, names: names.slice(offset, end), ...(end < names.length ? { nextOffset: end } : {}) } : null,
      ...(!names ? { catalogError: 'Connected, but the built-in workflow directory could not be read. Retry the connection.' } : {}),
      publishedForThisChat: { total: published.length, workflows: published.slice(0, CATALOG_PAGE_SIZE) },
    }
  }

  function checkConversation(source, exec) {
    exec.signal?.throwIfAborted()
    assertEnabled()
    if (!source || !session.authorized(source)) throw problem('ComfyUI is unavailable in this conversation.', 403)
  }

  async function assertBuiltinCurrent({ address, generation }, source, exec) {
    const { managed: current } = await invokeRuntime('status', {})
    await session.assertWritable()
    checkConversation(source, exec)
    if (current?.state !== 'running' || current.address !== address || current.generation !== generation) {
      throw problem('The built-in ComfyUI engine changed during the request. Connect again.', 409)
    }
  }

  async function connectBuiltin({ start = true, query = '', offset = 0, workflowName: selectedName }, source, exec) {
    if (source.roomId || !await session.directRequest(exec, source)) {
      throw problem('Ask in a direct MoMo Agent or Bot chat to inspect the built-in editor. Groups can list their published workflows.', 403)
    }
    if (typeof start !== 'boolean' || typeof query !== 'string' || query.length > 200 || !Number.isSafeInteger(offset) || offset < 0) {
      throw problem('Use a short workflow name and a non-negative offset.')
    }
    const requestedName = nameOf(selectedName)
    if (selectedName !== undefined && !requestedName) throw problem('Use the exact saved workflow name from the built-in catalog.')
    let runtime = await invokeRuntime('status', {}).catch(() => {
      throw problem('Could not check the built-in ComfyUI runtime. Retry from MoMo Desktop.', 503)
    })
    checkConversation(source, exec)
    const managed = runtime.managed
    if (start && managed?.installed && ['stopped', 'starting', 'error', 'cancelled'].includes(managed.state)) {
      session.assertCanRun?.(exec)
      runtime = await invokeRuntime('startManaged', {}).catch(() => {
        throw problem('The built-in ComfyUI engine could not start. Check Runtime in the ComfyUI plugin and retry.', 503)
      })
      checkConversation(source, exec)
    }
    if (runtime.managed?.state !== 'running') {
      const state = runtime.managed?.supported === false ? 'unsupported' : runtime.managed?.state ?? 'unavailable'
      return { ...BUILTIN, connected: false, state, installed: runtime.managed?.installed === true }
    }
    const instance = await syncManaged(runtime, { probe: true }).catch(() => null)
    checkConversation(source, exec)
    if (!instance) throw problem('The built-in ComfyUI engine did not pass its connection check. Check Runtime in the ComfyUI plugin and retry.', 503)
    const [files, active] = await Promise.all([
      runner.listWorkflows(instance).catch(() => null),
      invokeRuntime('managedWorkflow', {}).catch(() => null),
    ])
    const engine = { address: runtime.managed.address, generation: instance.generation }
    await assertBuiltinCurrent(engine, source, exec)
    let access = builtinAccess(source)
    let savedWorkflow
    if (requestedName) {
      if (!files) throw problem('The built-in workflow directory could not be read. Try again.', 503)
      const matches = builtinFiles(files, access.hidden).filter(file => nameKey(file.name) === nameKey(requestedName))
      if (!matches.length) throw missing('saved workflow')
      if (matches.length > 1) throw problem('Several saved workflows have that name. Give the intended file a unique name in ComfyUI and try again.', 409)
      const [file] = matches
      const graph = await runner.readWorkflow(instance, file.path).catch(() => null)
      await assertBuiltinCurrent(engine, source, exec)
      access = builtinAccess(source)
      if (access.hidden.has(file.path)) throw missing('saved workflow')
      if (!graph) throw problem('The built-in ComfyUI could not read that saved workflow. Check the file and try again.', 502)
      savedWorkflow = { name: file.name, ...savedWorkflowStructure(session, graph) }
    }
    return {
      ...BUILTIN, connected: true, state: 'running', version: instance.version, device: instance.device,
      ...builtinCatalog(access, files, active, query, offset),
      ...(savedWorkflow ? { savedWorkflow } : {}),
    }
  }

  async function modelAction(action, body, exec) {
    assertEnabled()
    await session.assertWritable()
    const source = session.fromExecution(exec)
    checkConversation(source, exec)
    switch (action) {
      case 'connectBuiltin': return connectBuiltin(body, source, exec)
      case 'list': {
        checkInstanceFilter(body.instance)
        const workflows = store.list('workflows').filter(item => available(item, source)
          && (!body.instance || instanceKind(item) === body.instance))
        return matchingWorkflows(workflows, body.query)
      }
      case 'run': {
        const workflow = byId('workflow', body.workflowId)
        if (!available(workflow, source) || workflow.revision !== body.revision) throw problem('Use the latest published version of an available workflow.', 403)
        checkInstanceFilter(body.instance)
        if (body.instance && instanceKind(workflow) !== body.instance) throw problem('This workflow belongs to another ComfyUI instance. List the requested instance’s workflows again.', 409)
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
      canvasRequest?.abort()
      await Promise.all([toggleQueue, importQueue])
      setToolsEnabled(false)
      await disableJobs()
      store.close()
    },
  }
}
