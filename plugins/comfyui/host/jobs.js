import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, link, lstat, mkdir, open, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { MAX_ACTIVE_JOBS, checkGraph, checkLocalNodes, clearReplacedPhotos, digest, prepareInputs, problem } from './workflows.js'

const ACTIVE = new Set(['preparing', 'submitting', 'submission_unknown', 'queued', 'running', 'recovering', 'collecting'])
const POLLED = [...ACTIVE].filter(status => status !== 'preparing' && status !== 'submitting')
const FINAL = new Set(['succeeded', 'cancelled', 'failed'])
const IMAGES = /\.(?:png|jpe?g|webp|gif|bmp)$/i
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const OPEN_REGULAR = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
const STOPPED = 'The MoMo-managed ComfyUI instance stopped before this task finished. Run the workflow again.'
const LINK_UNAVAILABLE = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EPERM', 'ENOSYS'])

export const pathInside = (root, path) => {
  const rel = relative(root, path)
  return Boolean(rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

const outputName = path => {
  const name = basename(String(path).replaceAll('\\', '/')).replace(/[^\p{L}\p{N} ._-]/gu, '_').replace(/^[. ]+|[. ]+$/gu, '').slice(-120)
  return name || 'output'
}

function requestError(error) {
  return error?.comfyError || typeof error?.code === 'string' && error.code.startsWith('comfyui/')
    ? String(error.message).slice(0, 500)
    : 'The workflow operation could not finish. Check the ComfyUI instance and try again.'
}

export function jobView(job) {
  return {
    id: job.id, workflowId: job.workflowId, revision: job.revision, name: job.name, instanceId: job.instanceId,
    status: job.status, createdAt: job.createdAt, updatedAt: job.updatedAt, source: job.source,
    ...(job.runCount ? { runIndex: job.runIndex, runCount: job.runCount } : {}),
    error: job.error ?? null, queuePosition: job.queuePosition ?? null, progress: job.progress ?? null,
    outputs: (job.outputs ?? []).map(({ id, name, bytes }) => ({ id, name, bytes })),
  }
}

async function readImagePath(roots, raw) {
  const primary = roots.find(root => root.primary) ?? roots[0]
  if (!primary || typeof raw !== 'string' || raw.includes('\0')) throw problem('Select a permitted workspace image.')
  const path = resolve(primary.path, raw)
  const target = await realpath(path).catch(() => '')
  if (!target || !IMAGES.test(target) || !roots.some(root => pathInside(root.path, path) && pathInside(root.path, target))) throw problem('Select an image inside this conversation’s authorized workspace.')
  const handle = await open(target, OPEN_REGULAR)
  try {
    const info = await handle.stat()
    const linked = await lstat(target)
    if (!linked.isFile() || info.ino !== linked.ino || info.dev !== linked.dev || (await realpath(target)) !== target
      || info.size === 0 || info.size > MAX_IMAGE_BYTES) throw problem('Select a regular image file up to 8 MiB.')
    const buffer = Buffer.alloc(info.size + 1)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (bytesRead !== info.size) throw problem('The selected image changed while it was being opened.')
    return { name: basename(target), bytes: buffer.subarray(0, bytesRead) }
  } finally {
    await handle.close()
  }
}

function readUiImage(raw) {
  if (typeof raw?.name !== 'string' || !IMAGES.test(raw.name) || typeof raw.data !== 'string'
    || raw.data.length > 4 * Math.ceil(MAX_IMAGE_BYTES / 3) || !/^[a-z0-9+/]+={0,2}$/i.test(raw.data)) throw problem('Select an image file up to 8 MiB.')
  const bytes = Buffer.from(raw.data, 'base64')
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) throw problem('Select an image file up to 8 MiB.')
  return { name: outputName(raw.name), bytes }
}

function stageChild(root, task, name) {
  const directory = join(root, 'MoMo-ComfyUI-' + task.id)
  return { directory, path: join(directory, name) }
}

async function createDirectory(root, directory) {
  await mkdir(directory, { mode: 0o700 }).catch(error => { if (error?.code !== 'EEXIST') throw error })
  const info = await lstat(directory)
  if (!info.isDirectory() || (await realpath(directory)) !== directory || !pathInside(root, directory)) throw problem('The workflow output directory is no longer valid.')
}

async function outputHash(path, bytes, signal) {
  const handle = await open(path, OPEN_REGULAR)
  try {
    const [entry, info, canonical] = await Promise.all([lstat(path), handle.stat(), realpath(path)])
    if (!entry.isFile() || info.ino !== entry.ino || info.dev !== entry.dev || info.size !== bytes || canonical !== path) return null
    const hash = createHash('sha256')
    for await (const chunk of handle.createReadStream({ autoClose: false, signal })) hash.update(chunk)
    return hash.digest('hex')
  } finally {
    await handle.close()
  }
}

async function saveOutput(staging, path, bytes, sha256, signal) {
  try {
    try { await link(staging, path) }
    catch (error) {
      if (!LINK_UNAVAILABLE.has(error.code)) throw error
      await copyFile(staging, path, constants.COPYFILE_EXCL)
    }
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    if (await outputHash(path, bytes, signal).catch(() => null) !== sha256) {
      throw problem('A different file already exists at the destination.')
    }
  }
}

export function createComfyJobs({ dir, store, runner, getInstance, cliCommand, authorize, rootsFor, deliver, now = Date.now }) {
  const pending = new Map()
  const observing = new Map()
  const watchers = new Map()
  const work = new Set()
  const privateRoot = join(dir, 'files')
  const controller = new AbortController()
  let polling = false

  const change = (job, update) => store.put('jobs', { ...store.get('jobs', job.id), ...update, updatedAt: now() })
  const get = id => {
    const job = store.get('jobs', id)
    if (!job) throw problem('This ComfyUI task no longer exists.', 404)
    return job
  }
  const allowed = (job, by) => {
    if (!by) return
    if (job.source.sessionId !== by.sessionId || !authorize(job, by)) throw problem('This ComfyUI task is unavailable in this conversation.', 404)
  }
  const track = run => {
    work.add(run)
    void run.finally(() => work.delete(run)).catch(() => {})
    return run
  }
  function subscribe(job, instance) {
    if (!runner.watch || watchers.has(job.id)) return
    const stop = runner.watch(instance, job.id, progress => {
      const current = store.get('jobs', job.id)
      if (progress.promptId === current?.promptId && ['queued', 'running', 'recovering'].includes(current.status)) {
        change(current, { status: 'running', progress: { current: progress.current, total: progress.total, nodeId: progress.nodeId } })
      }
    })
    watchers.set(job.id, stop)
  }

  async function temporaryImage(job, raw, address, attachment) {
    const files = job.source.sessionId ? await rootsFor(job.source) : []
    const data = typeof raw === 'string' ? await readImagePath(files, raw)
      : !job.source.sessionId ? readUiImage(raw)
        : attachment && raw && Object.keys(raw).length === 1 ? await attachment(raw.attachment) : null
    if (!data) throw problem('Use a file path in this conversation’s authorized workspace.')
    await mkdir(privateRoot, { recursive: true, mode: 0o700 })
    const file = join(privateRoot, job.id + '-' + randomUUID() + extname(data.name))
    try {
      await writeFile(file, data.bytes, { flag: 'wx', mode: 0o600 })
      const uploaded = await runner.uploadImage(address, { path: file, name: basename(file) })
      return uploaded.subfolder ? uploaded.subfolder + '/' + uploaded.name : uploaded.name
    } finally { await rm(file, { force: true }).catch(() => {}) }
  }

  async function run(job, workflow, values, attachment) {
    const signal = controller.signal
    let current = job
    try {
      if (job.source.sessionId && !authorize(job, job.source)) throw problem('Access to this workflow changed before it was submitted.', 403)
      const instance = await getInstance(job.instanceId, { start: true })
      const cli = await cliCommand()
      const graph = structuredClone(workflow.apiGraph ?? workflow.graph)
      const catalog = await runner.catalog(instance)
      checkLocalNodes(graph, catalog)
      clearReplacedPhotos(graph, values)
      for (const { binding, value } of values) {
        signal.throwIfAborted()
        graph[binding.nodeId].inputs[binding.input] = binding.type === 'image' ? await temporaryImage(job, value, instance, attachment) : value
      }
      signal.throwIfAborted()
      if (instance.generation && (await getInstance(job.instanceId)).generation !== instance.generation) throw problem(STOPPED, 409)
      signal.throwIfAborted()
      if (job.source.sessionId && !authorize(job, job.source)) throw problem('Access to this workflow changed before it was submitted.', 403)
      if (job.runCount && job.runCount > (store.get('workflows', job.workflowId)?.maxRuns ?? 1)) throw problem('The limit for separate runs changed before submission.', 403)
      subscribe(job, instance)
      current = change(job, { status: 'submitting', generation: instance.generation })
      const { promptId } = await runner.submit({ address: instance, cli, graph: checkGraph(graph), clientId: job.id, signal })
      change(current, { status: 'queued', promptId })
    } catch (error) {
      // A lost acknowledgement must never lead to another POST.
      const ambiguous = current.status === 'submitting' && error?.submissionRejected !== true
      updateTrial(change(current, { status: ambiguous ? 'submission_unknown' : 'failed', error: requestError(error) }))
    }
  }

  function start(workflow, inputs, { source = {}, requestId, trial = false, attachment } = {}) {
    if (controller.signal.aborted) throw problem('The ComfyUI plugin is stopping.', 503)
    const requestKey = typeof requestId === 'string' && requestId ? digest([source.sessionId ?? 'trial', requestId]) : undefined
    const existing = requestKey && store.byRequest(requestKey)
    const values = inputs.map(input => prepareInputs(workflow, input))
    // Bind a retry to its effective inputs without persisting prompts or uploaded bytes.
    const inputHash = requestKey && digest(values.map(run => run.map(({ binding, value }) => [binding.name, value])))
    if (existing) {
      if (existing.workflowId !== workflow.id || existing.revision !== workflow.revision || (existing.runCount ?? 1) !== inputs.length
        || existing.inputHash && existing.inputHash !== inputHash) {
        throw problem('This request already belongs to a different workflow run.', 409)
      }
      return (existing.runIds ?? [existing.id]).map(id => jobView(get(id)))
    }
    const active = store.jobsByStatus([...ACTIVE]).filter(job => job.instanceId === workflow.instanceId && job.status !== 'submission_unknown')
    if (trial && active.some(job => job.id === workflow.lastTrial?.id && job.status !== 'recovering')) {
      throw problem('A trial is already in progress. Check its status in Jobs.', 409)
    }
    if (active.length + inputs.length > MAX_ACTIVE_JOBS) {
      throw problem('This request would exceed the limit of 16 active tasks. Wait for a task to finish and try again.', 409)
    }
    const createdAt = now()
    const runIds = inputs.map(() => randomUUID())
    const jobs = runIds.map((id, index) => ({
      id, ...(index === 0 ? { requestKey, inputHash } : {}), workflowId: workflow.id, revision: workflow.revision, name: workflow.name,
      instanceId: workflow.instanceId, status: 'preparing', createdAt, updatedAt: createdAt, source, trial, outputs: [],
      ...(runIds.length > 1 ? { runIndex: index + 1, runCount: runIds.length } : {}),
    }))
    if (jobs.length > 1) jobs[0].runIds = runIds
    store.createJobs(jobs, trial ? workflow : null)
    const previous = pending.get(workflow.instanceId)
    const promise = track(Promise.resolve(previous).catch(() => {}).then(async () => {
      for (const [index, job] of jobs.entries()) {
        if (controller.signal.aborted) break
        await run(job, workflow, values[index], attachment)
        if (index + 1 < jobs.length && ['failed', 'submission_unknown', 'cancelled'].includes(get(job.id).status)) {
          for (const remaining of jobs.slice(index + 1)) {
            change(remaining, { status: 'cancelled', error: 'An earlier submission was not confirmed. This run was skipped.' })
          }
          break
        }
      }
    }))
    pending.set(workflow.instanceId, promise)
    void promise.finally(() => { if (pending.get(workflow.instanceId) === promise) pending.delete(workflow.instanceId) }).catch(() => {})
    return jobs.map(jobView)
  }

  async function resultRoot(job) {
    if (job.trial) {
      await mkdir(privateRoot, { recursive: true, mode: 0o700 })
      return realpath(privateRoot)
    }
    const roots = await rootsFor(job.source)
    const selected = roots.find(root => root.primary) ?? roots[0]
    if (!selected) throw problem('Choose an authorized project folder to save this task’s results.')
    return realpath(selected.path)
  }

  async function collect(job, instance, remoteOutputs) {
    let current = job
    try {
      if (!job.trial && !authorize(job, job.source)) throw problem('Access to this workflow changed before the result could be delivered.', 403)
      const root = await resultRoot(job)
      const signal = controller.signal
      const outputs = [...job.outputs]
      for (const output of outputs) {
        if (!pathInside(root, output.path) || !output.sha256 || await outputHash(output.path, output.bytes, signal).catch(() => null) !== output.sha256) {
          throw problem('A saved ComfyUI output was moved or its contents changed.')
        }
      }
      for (const [index, remote] of (remoteOutputs ?? []).entries()) {
        signal.throwIfAborted()
        const id = String(index + 1)
        if (outputs.some(item => item.id === id)) continue
        const name = id + '-' + outputName(remote.filename)
        const dest = stageChild(root, job, name)
        await createDirectory(root, dest.directory)
        const staging = dest.path + '.' + randomUUID() + '.part'
        try {
          const { bytes } = await runner.downloadOutput(instance, remote, staging, { signal })
          const sha256 = await outputHash(staging, bytes, signal)
          if (!sha256) throw problem('The downloaded ComfyUI output could not be verified.')
          await saveOutput(staging, dest.path, bytes, sha256, signal)
          outputs.push({ id, name, bytes, path: dest.path, sha256 })
        } finally { await rm(staging, { force: true }).catch(() => {}) }
        current = change(current, { outputs })
      }
      if (!job.trial && outputs.length > 0) {
        if (!authorize(current, job.source)) throw problem('Access to this workflow changed before the result could be delivered.', 403)
        const location = await deliver(current)
        if (location) current = change(current, { source: { ...current.source, ...location } })
      }
      return change(current, { status: 'succeeded', error: null })
    } catch (error) {
      if (controller.signal.aborted) return current
      return change(current, { status: 'delivery_failed', error: requestError(error) })
    }
  }

  function updateTrial(job) {
    if (!ACTIVE.has(job.status) && watchers.has(job.id)) {
      watchers.get(job.id)()
      watchers.delete(job.id)
    }
    if (!job.trial) return
    const workflow = store.get('workflows', job.workflowId)
    if (workflow?.revision === job.revision && workflow.lastTrial?.id === job.id && workflow.lastTrial.status !== job.status) {
      store.put('workflows', { ...workflow, lastTrial: { id: job.id, status: job.status } })
    }
  }

  function interrupted(job) {
    const current = get(job.id)
    if (!ACTIVE.has(current.status)) return
    updateTrial(change(current, { status: current.status === 'collecting' ? 'delivery_failed' : 'failed', error: STOPPED }))
  }

  function markRecovering(job) {
    const current = get(job.id)
    if (['queued', 'running'].includes(current.status)) {
      change(current, { status: 'recovering', queuePosition: null, progress: null })
    }
  }

  async function observeInner(job) {
    try {
      if (job.status === 'collecting' && job.outputs.length === (job.remoteOutputs ?? []).length) {
        updateTrial(await collect(job, null, job.remoteOutputs))
        return
      }
      const instance = await getInstance(job.instanceId)
      if (job.generation && instance.generation !== job.generation) {
        interrupted(job)
        return
      }
      if (!job.promptId) {
        const id = await runner.findJob(instance, job.id)
        if (!id || store.get('jobs', job.id).status !== job.status) return
        job = change(job, { promptId: id, status: 'queued', error: null })
      }
      if (job.status === 'collecting') {
        updateTrial(await collect(job, instance, job.remoteOutputs))
        return
      }
      subscribe(job, instance)
      const remote = await runner.job(instance, job.promptId)
      if (remote.status === 'unknown') return markRecovering(job)
      if (!['queued', 'running', 'failed', 'succeeded', 'cancelled'].includes(remote.status)) return
      const current = store.get('jobs', job.id)
      if (FINAL.has(current.status) || current.status === 'delivery_failed') return
      if (remote.status === 'succeeded') {
        const task = change(current, { status: 'collecting', remoteOutputs: remote.outputs ?? [] })
        updateTrial(await collect(task, instance, task.remoteOutputs))
      } else {
        const update = { status: remote.status, error: remote.status === 'failed' ? String(remote.detail ?? 'ComfyUI could not complete this task.').slice(0, 500) : null, queuePosition: remote.position ?? null, progress: remote.progress ?? current.progress ?? null }
        if (Object.entries(update).some(([key, value]) => JSON.stringify(current[key] ?? null) !== JSON.stringify(value))) updateTrial(change(current, update))
      }
    } catch (error) {
      if (job.generation && error?.code === 'comfyui/managed_stopped') interrupted(job)
      else if (!controller.signal.aborted && job.promptId) markRecovering(job)
    }
  }

  function observe(job) {
    if (!observing.has(job.id)) {
      const poll = observeInner(job).finally(() => observing.delete(job.id))
      observing.set(job.id, poll)
    }
    return observing.get(job.id)
  }

  async function tick() {
    if (polling || controller.signal.aborted) return
    polling = true
    try {
      const jobs = store.jobsByStatus(POLLED)
      // Keep a bounded number of requests to a busy local server.
      for (const job of jobs) {
        if (controller.signal.aborted) break
        await observe(job)
      }
    } finally { polling = false }
  }

  function recover() {
    for (const job of store.jobsByStatus(['preparing', 'submitting'])) {
      if (job.status === 'preparing') updateTrial(change(job, { status: 'failed', error: 'MoMo closed before submitting this task. You can run it again.' }))
      if (job.status === 'submitting') change(job, { status: 'submission_unknown', error: 'MoMo closed while awaiting the server acknowledgement.' })
    }
    // A crash can separate a terminal job write from the matching workflow update.
    for (const { lastTrial } of store.list('workflows')) {
      if (!lastTrial || FINAL.has(lastTrial.status)) continue
      const job = store.get('jobs', lastTrial.id)
      if (job && job.status !== lastTrial.status) updateTrial(job)
    }
  }

  async function cancel(id, by) {
    const job = get(id)
    allowed(job, by)
    if (!job.promptId || !['queued', 'running'].includes(job.status)) throw problem('Only a confirmed queued or running task can be cancelled.', 409)
    const instance = await getInstance(job.instanceId)
    if (job.generation && instance.generation !== job.generation) {
      interrupted(job)
      return jobView(get(id))
    }
    const result = await runner.cancel(instance, job.promptId)
    if (!result.supported) throw problem('This ComfyUI version cannot safely cancel this running task. Use the official editor.', 409)
    const verified = await runner.job(instance, job.promptId)
    if (result.cancelled && verified.status === 'unknown') {
      const current = get(id)
      if (['queued', 'running', 'recovering'].includes(current.status)) updateTrial(change(current, { status: 'cancelled', error: null }))
    } else await observe(get(id))
    return jobView(get(id))
  }

  function retry(id) {
    const job = get(id)
    if (job.status !== 'delivery_failed') throw problem('This task has no pending file delivery.', 409)
    change(job, { status: 'collecting', error: null })
    return jobView(get(id))
  }

  async function file(id, outputId) {
    const job = get(id)
    if (!job.trial && !authorize(job, job.source)) throw problem('This workflow result is no longer available.', 404)
    const output = job.outputs.find(item => item.id === outputId)
    if (!output) throw problem('This workflow result is no longer available.', 404)
    const root = await resultRoot(job)
    const target = await realpath(output.path).catch(() => '')
    if (target !== output.path || !pathInside(root, target) || !(await lstat(target)).isFile()) throw problem('This workflow result is no longer available.', 404)
    return target
  }

  async function waitFor(id, by, signal, limit = 3000) {
    const deadline = now() + limit
    for (let job = get(id); ; job = get(id)) {
      allowed(job, by)
      if (!ACTIVE.has(job.status) || now() >= deadline) return jobView(job)
      await wait(250, undefined, { signal })
    }
  }

  return {
    start, recover, tick, cancel, retry, file, waitFor,
    list: () => store.recentJobs(200).map(jobView),
    get(id, by) { const job = get(id); allowed(job, by); return jobView(job) },
    async close() {
      controller.abort()
      for (const stop of watchers.values()) stop()
      watchers.clear()
      await Promise.allSettled(work)
      await Promise.allSettled(observing.values())
      while (polling) await wait(25)
    },
  }
}
