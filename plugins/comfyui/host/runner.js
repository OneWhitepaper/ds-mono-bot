import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, link, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

const MIB = 1024 ** 2
const MAX_WORKFLOW = 8 * MIB
const MAX_JSON = 32 * MIB
const MAX_INPUT = 32 * MIB
const MAX_OUTPUT = 2 * 1024 * MIB
const REQUEST_TIMEOUT = 15_000
const CLI_TIMEOUT = 45_000
const PATH_PART_MAX = 240
const PATH_MAX = 1000
const IDENTIFIER = /^[a-zA-Z0-9_-]{1,128}$/
const COMFY_USER = /^[a-zA-Z0-9._-]{1,96}$/
const UNSAFE_PATH_PART = /[\\/:<>|"*?\u0000-\u001f\u007f]|%[0-9a-f]{2}/i
const OUTPUT_TYPES = new Set(['output', 'temp'])
const ENV_KEYS = [
  'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME',
  'XDG_DATA_HOME', 'SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'TMPDIR',
]
const REJECTED_BEFORE_SUBMIT = new Set([
  'argument_invalid', 'client_id_rejected', 'conversion_crash', 'conversion_error',
  'invalid_output_node_ids', 'partner_node_requires_credential', 'prompt_rejected',
  'server_not_running', 'spend_consent_required', 'workflow_empty', 'workflow_not_api_format',
])

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function problem(code, message, fields) {
  return Object.assign(new Error(message), { code, comfyError: true, ...fields })
}

export function normalizeComfyAddress(input) {
  // Keep v4 localhost deterministic and reject URL parser aliases, credentials, and paths.
  const match = /^(?:http:\/\/)?(localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?\/?$/i.exec(
    typeof input === 'string' ? input.trim() : '',
  )
  const port = match?.[2] === undefined ? 8188 : Number(match[2])
  if (!match || port < 1 || port > 65535) {
    throw problem('invalid_address', 'Enter a local ComfyUI HTTP address, such as 127.0.0.1:8188.')
  }
  const host = match[1] === '[::1]' ? '[::1]' : '127.0.0.1'
  return `http://${host}:${port}`
}

function targetOf(address) {
  const url = normalizeComfyAddress(object(address) ? address.url ?? address.address : address)
  const user = object(address) ? address.user || undefined : undefined
  if (user !== undefined && (typeof user !== 'string' || !COMFY_USER.test(user))) {
    throw problem('invalid_user', 'Select a valid ComfyUI user.')
  }
  return { url, user }
}

function pathPart(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= PATH_PART_MAX
    && value !== '.' && value !== '..' && !UNSAFE_PATH_PART.test(value)
}

function relativePath(value) {
  return typeof value === 'string' && value.length <= PATH_MAX && value.split('/').every(pathPart)
}

export function workflowPath(value) {
  return relativePath(value) && value.startsWith('workflows/') && /\.json$/i.test(value) && !value.endsWith('/.index.json')
}

function outputFile(value) {
  if (!object(value) || !pathPart(value.filename) || value.filename.includes('..')
    || /\s\[[^\]]+\]$/.test(value.filename)) return null
  const subfolder = value.subfolder ?? ''
  const type = value.type ?? 'output'
  if ((subfolder !== '' && !relativePath(subfolder)) || !OUTPUT_TYPES.has(type)) return null
  return { filename: value.filename, subfolder, type }
}

function shortText(value) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 400) : ''
}

async function readResponse(response, limit) {
  if (!response.body) return Buffer.alloc(0)
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body.cancel().catch(() => {})
    throw problem('response_too_large', 'ComfyUI returned more data than MoMo can read for this request.')
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > limit) throw problem('response_too_large', 'ComfyUI returned more data than MoMo can read for this request.')
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks, size)
}

function validId(value) {
  return typeof value === 'string' && IDENTIFIER.test(value)
}

function requireId(value) {
  if (!validId(value)) throw problem('invalid_job_id', 'ComfyUI returned an invalid task identifier.')
  return value
}

function requestBody(value) {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) }
}

function queueItems(queue, key) {
  return Array.isArray(queue[key]) ? queue[key].filter(row => Array.isArray(row) && validId(row[1])) : []
}

function jobHistory(entry) {
  if (!object(entry)) return null
  const state = entry.status
  const messages = Array.isArray(state?.messages) ? state.messages : []
  const failure = messages.find(message => Array.isArray(message) && message[0] === 'execution_error')?.[1]
  if (failure || state?.status_str === 'error') {
    if (messages.some(message => Array.isArray(message) && message[0] === 'execution_interrupted')) {
      return { status: 'cancelled', outputs: [] }
    }
    return {
      status: 'failed', outputs: [],
      detail: shortText(failure?.exception_message) || 'ComfyUI could not complete the workflow.',
    }
  }
  if (messages.some(message => Array.isArray(message) && message[0] === 'execution_interrupted')) {
    return { status: 'cancelled', outputs: [] }
  }
  if (state?.completed !== true && state?.status_str !== 'success') return null
  const outputs = new Map()
  for (const [nodeId, items] of Object.entries(entry.outputs ?? {})) {
    for (const values of Object.values(items ?? {})) {
      if (!Array.isArray(values)) continue
      for (const item of values) {
        const file = outputFile(item)
        if (!file) continue
        outputs.set(JSON.stringify([file.type, file.subfolder, file.filename]), { nodeId, ...file })
      }
    }
  }
  const files = [...outputs.values()]
  const saved = files.filter(file => file.type === 'output')
  return { status: 'succeeded', outputs: saved.length ? saved : files }
}

function compactErrors(error) {
  if (!Array.isArray(error?.details?.node_errors)) return undefined
  return error.details.node_errors.slice(0, 12).flatMap(node => {
    if (!object(node)) return []
    return (Array.isArray(node.errors) ? node.errors : []).slice(0, 4).map(item => ({
      nodeId: shortText(node.node_id),
      nodeType: shortText(node.class_type),
      message: shortText(item?.message) || shortText(item),
      detail: shortText(item?.details),
    }))
  })
}

function cliError(error, submitting) {
  const code = typeof error?.code === 'string' && IDENTIFIER.test(error.code) ? error.code : 'cli_failed'
  const clientRejected = code === 'client_error' && [400, 401, 403, 404, 405, 422].includes(error?.details?.status)
  const uncertain = submitting && !REJECTED_BEFORE_SUBMIT.has(code) && !clientRejected
  return problem(uncertain ? 'submission_unknown' : code,
    shortText(error?.message) || (uncertain
      ? 'ComfyUI may have received the task. Check the queue before trying again.'
      : 'The ComfyUI command could not complete.'),
    { ...(uncertain ? { cliCode: code, submissionUnknown: true } : { submissionRejected: submitting }),
      nodeErrors: compactErrors(error) })
}

function graphBytes(graph) {
  if (!object(graph)) throw problem('invalid_workflow', 'Select a ComfyUI workflow JSON object.')
  const bytes = JSON.stringify(graph)
  if (Buffer.byteLength(bytes) > MAX_WORKFLOW) {
    throw problem('workflow_too_large', 'This workflow is too large to import.')
  }
  return bytes
}

function cliEnvironment(cli, target, fallbackHome) {
  const env = {}
  for (const key of ENV_KEYS) {
    if (typeof cli.env?.[key] === 'string') env[key] = cli.env[key]
  }
  return {
    HOME: fallbackHome, USERPROFILE: fallbackHome, ...env,
    COMFY_LOCAL_URL: target.url, COMFY_WHERE: 'local', COMFY_NO_WATCH: '1',
    COMFY_NO_TELEMETRY: '1', DO_NOT_TRACK: '1', GIT_PYTHON_REFRESH: 'quiet', NO_PROXY: '*', PYTHONUTF8: '1',
  }
}

function readCli(spawnImpl, cli, args, target, signal, temporaryHome) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawnImpl(cli.executable, [...(cli.args ?? []), ...args], {
        cwd: cli.cwd ?? temporaryHome, env: cliEnvironment(cli, target, temporaryHome), signal, windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'], shell: false,
      })
    } catch (error) {
      reject(error)
      return
    }
    const chunks = []
    let size = 0
    child.stdout.on('data', chunk => {
      size += chunk.length
      if (size > MAX_JSON) {
        child.kill()
        reject(problem('cli_output_too_large', 'ComfyUI returned too much command output.'))
      } else {
        chunks.push(chunk)
      }
    })
    child.once('error', reject)
    child.once('close', code => {
      if (size > MAX_JSON) return
      const events = []
      for (const line of Buffer.concat(chunks, size).toString('utf8').split('\n')) {
        if (!line.trim()) continue
        try { events.push(JSON.parse(line)) } catch { /* Ignore startup banners from CLI dependencies. */ }
      }
      resolve({ code, events })
    })
  })
}

export function createComfyRunner({ fetchImpl = globalThis.fetch, spawnImpl = spawn, WebSocketImpl = globalThis.WebSocket } = {}) {
  async function request(address, path, init = {}, timeout = REQUEST_TIMEOUT) {
    const { url, user } = targetOf(address)
    const signal = init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout)
    const response = await fetchImpl(url + path, {
      ...init, signal, redirect: 'error', credentials: 'omit',
      headers: { ...init.headers, ...(user === undefined ? {} : { 'comfy-user': user }) },
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw problem('comfy_http_error', `The ComfyUI server returned HTTP ${response.status}.`, { status: response.status })
    }
    return response
  }

  async function json(address, path, init, limit = MAX_JSON, timeout = REQUEST_TIMEOUT) {
    const bytes = await readResponse(await request(address, path, init, timeout), limit)
    try { return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')) } catch {
      throw problem('invalid_response', 'The ComfyUI server returned invalid JSON.')
    }
  }

  async function stats(address, { timeout, limit } = {}) {
    const result = await json(address, '/system_stats', undefined, limit, timeout)
    const version = shortText(result?.system?.comfyui_version)
    if (!version || !Array.isArray(result.devices)) {
      throw problem('not_comfyui', 'This address did not return ComfyUI system information.')
    }
    return {
      version,
      pythonVersion: shortText(result.system.python_version),
      pytorchVersion: shortText(result.system.pytorch_version),
      os: shortText(result.system.os),
      devices: result.devices.slice(0, 16).filter(object).map(device => ({
        name: shortText(device.name), type: shortText(device.type),
        totalMemory: Number.isSafeInteger(device.vram_total) ? device.vram_total : null,
      })),
    }
  }

  function catalog(address) {
    return json(address, '/object_info')
  }

  async function listModels(address, category) {
    if (category === undefined) return json(address, '/models')
    if (!pathPart(category)) throw problem('invalid_model_category', 'Invalid ComfyUI model category.')
    return json(address, `/models/${encodeURIComponent(category)}`)
  }

  async function listWorkflows(address) {
    let entries
    try {
      entries = await json(address, '/v2/userdata?path=workflows')
    } catch (error) {
      if (error.status !== 404 && error.status !== 405) throw error
      try {
        entries = await json(address, '/userdata?dir=workflows&recurse=true&full_info=true')
      } catch (legacyError) {
        if (legacyError.status === 404) return []
        throw legacyError
      }
      if (!Array.isArray(entries)) throw problem('invalid_response', 'ComfyUI returned an invalid workflow list.')
      entries = entries.flatMap(entry => {
        const item = typeof entry === 'string' ? { path: entry } : entry
        return typeof item?.path === 'string' ? [{ ...item, path: `workflows/${item.path}`, type: 'file' }] : []
      })
    }
    if (!Array.isArray(entries)) throw problem('invalid_response', 'ComfyUI returned an invalid workflow list.')
    return [...new Map(entries.flatMap(entry => {
      if (entry?.type !== 'file' || !workflowPath(entry.path)) return []
      return [[entry.path, {
        path: entry.path, name: entry.path.split('/').at(-1).replace(/\.json$/i, ''),
        ...(Number.isSafeInteger(entry.size) && entry.size >= 0 ? { size: entry.size } : {}),
        ...(Number.isFinite(entry.modified) ? { modified: entry.modified } : {}),
      }]]
    })).values()].sort((a, b) => a.path.localeCompare(b.path))
  }

  async function readWorkflow(address, path) {
    if (!workflowPath(path)) throw problem('invalid_workflow_path', 'Select a saved ComfyUI JSON workflow.')
    const graph = await json(address, `/userdata/${encodeURIComponent(path)}`, undefined, MAX_WORKFLOW)
    if (!object(graph)) throw problem('invalid_workflow', 'Select a ComfyUI workflow JSON object.')
    return graph
  }

  async function execute({ address, cli, graph, clientId, signal }, submitting) {
    let temp
    let launched = false
    try {
      const target = targetOf(address)
      if (!cli?.executable || !isAbsolute(cli.executable) || (cli.cwd !== undefined && !isAbsolute(cli.cwd))) {
        throw problem('cli_unavailable', 'The MoMo ComfyUI command-line tools are unavailable.')
      }
      if (submitting) requireId(clientId)
      const content = graphBytes(graph)
      temp = await mkdtemp(join(tmpdir(), 'momo-comfy-'))
      const graphPath = join(temp, 'workflow.json')
      await writeFile(graphPath, content, { flag: 'wx', mode: 0o600 })
      const { hostname } = new URL(target.url)
      const port = target.url.split(':').at(-1)
      const args = [
        '--json-stream', 'run', '--workflow', graphPath, '--where', 'local',
        '--host', hostname.slice(0, 1) === '[' ? hostname.slice(1, -1) : hostname,
        '--port', port, '--timeout', '15',
        ...(submitting ? ['--client-id', clientId, '--no-watch', '--no-notify'] : ['--print-prompt']),
      ]
      const timeout = AbortSignal.timeout(CLI_TIMEOUT)
      const commandSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
      commandSignal.throwIfAborted()
      let result
      try {
        launched = true
        result = await readCli(spawnImpl, cli, args, target, commandSignal, temp)
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'EACCES') {
          throw problem('cli_unavailable', 'The MoMo ComfyUI command-line tools could not start.', { submissionRejected: submitting })
        }
        throw cliError(undefined, submitting)
      }
      const envelope = result.events.findLast(event => event?.schema === 'envelope/1')
      const data = envelope?.data
      if (submitting) {
        const queued = result.events.find(event => event?.type === 'queued' && event.client_id === clientId)
        const accepted = data?.status === 'queued' && data.client_id === clientId ? data : queued
        if (validId(accepted?.prompt_id)) return { promptId: accepted.prompt_id, clientId }
      } else if (result.code === 0 && envelope?.ok === true && object(data?.prompt)) {
        return data.prompt
      }
      throw cliError(envelope?.error, submitting)
    } catch (error) {
      if (submitting && !launched) error.submissionRejected = true
      throw error
    } finally {
      if (temp !== undefined) await rm(temp, { recursive: true, force: true }).catch(() => {})
    }
  }

  async function job(address, promptId) {
    requireId(promptId)
    const history = await json(address, `/history/${promptId}`)
    const finished = jobHistory(history?.[promptId])
    if (finished) return finished
    const queue = await json(address, '/queue')
    if (!object(queue)) throw problem('invalid_response', 'ComfyUI returned an invalid queue.')
    if (queueItems(queue, 'queue_running').some(row => row[1] === promptId)) {
      return { status: 'running', outputs: [] }
    }
    const position = queueItems(queue, 'queue_pending').sort((a, b) => a[0] - b[0]).findIndex(row => row[1] === promptId)
    return position === -1 ? { status: 'unknown', outputs: [] } : { status: 'queued', position: position + 1, outputs: [] }
  }

  function watch(address, clientId, onProgress) {
    requireId(clientId)
    const { url } = targetOf(address)
    if (typeof WebSocketImpl !== 'function') return () => {}
    const socket = new WebSocketImpl(`ws${url.slice(4)}/ws?clientId=${clientId}`)
    function onMessage(event) {
      if (typeof event.data !== 'string' || event.data.length > MIB) return
      let reply
      try { reply = JSON.parse(event.data) } catch { return }
      const data = reply?.data
      if (!validId(data?.prompt_id)) return
      if (reply.type === 'progress' && Number.isFinite(data.value) && Number.isFinite(data.max)
        && data.max > 0 && data.value >= 0) {
        onProgress({ promptId: data.prompt_id, nodeId: shortText(data.node),
          current: Math.min(data.value, data.max), total: data.max })
      } else if (reply.type === 'executing' && data.node != null) {
        onProgress({ promptId: data.prompt_id, nodeId: shortText(data.node) })
      }
    }
    socket.addEventListener('message', onMessage)
    return () => {
      socket.removeEventListener('message', onMessage)
      if (socket.readyState < 2) socket.close()
    }
  }

  async function findJob(address, clientId) {
    requireId(clientId)
    const queue = await json(address, '/queue')
    if (!object(queue)) throw problem('invalid_response', 'ComfyUI returned an invalid queue.')
    const ids = new Set(
      [...queueItems(queue, 'queue_running'), ...queueItems(queue, 'queue_pending')]
        .filter(row => row[3]?.client_id === clientId).map(row => row[1]),
    )
    const history = await json(address, '/history?max_items=50')
    for (const [promptId, entry] of Object.entries(history ?? {})) {
      if (validId(promptId) && entry?.prompt?.[3]?.client_id === clientId) ids.add(promptId)
    }
    return ids.size === 1 ? ids.values().next().value : null
  }

  async function cancel(address, promptId) {
    requireId(promptId)
    try {
      const reply = await json(address, `/api/jobs/${promptId}/cancel`, { method: 'POST' })
      return { supported: true, cancelled: reply?.cancelled === true }
    } catch (error) {
      if (error.status !== 404 && error.status !== 405) throw error
    }
    const before = await job(address, promptId)
    if (before.status !== 'queued') return { supported: false, cancelled: false }
    // Legacy queue removal only addresses this ID. It has no effect if the task just started.
    await readResponse(await request(address, '/queue', requestBody({ delete: [promptId] })), MIB)
    const after = await job(address, promptId)
    if (after.status !== 'unknown') {
      return { supported: after.status !== 'running', cancelled: after.status === 'cancelled' }
    }
    // The task may have finished between the first history read and the queue read.
    const latest = await json(address, `/history/${promptId}`)
    const terminal = jobHistory(latest?.[promptId])
    return { supported: true, cancelled: terminal === null || terminal.status === 'cancelled' }
  }

  async function uploadImage(address, { path, bytes, name }) {
    if (!pathPart(name) || !/\.(?:png|jpe?g|webp|gif|bmp|tiff?)$/i.test(name)) {
      throw problem('invalid_image', 'Select a supported image file.')
    }
    if (bytes === undefined) {
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      try {
        const stat = await handle.stat()
        if (!stat.isFile() || stat.size > MAX_INPUT) {
          throw problem('image_too_large', 'Select an image smaller than 32 MiB.')
        }
        const buffer = Buffer.alloc(stat.size + 1)
        let offset = 0
        while (offset < buffer.length) {
          const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset)
          if (bytesRead === 0) break
          offset += bytesRead
        }
        if (offset !== stat.size) throw problem('image_changed', 'The selected image changed while it was being read.')
        bytes = buffer.subarray(0, offset)
      } finally {
        await handle.close()
      }
    }
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_INPUT) {
      throw problem('image_too_large', 'Select a nonempty image smaller than 32 MiB.')
    }
    const form = new FormData()
    form.set('image', new Blob([bytes]), name)
    form.set('type', 'input')
    form.set('subfolder', 'momo')
    form.set('overwrite', 'false')
    const uploaded = await json(address, '/upload/image', { method: 'POST', body: form }, MIB)
    if (!pathPart(uploaded?.name) || uploaded?.type !== 'input' || uploaded?.subfolder !== 'momo') {
      throw problem('invalid_response', 'ComfyUI returned an invalid image reference.')
    }
    return { name: uploaded.name, type: uploaded.type, subfolder: uploaded.subfolder }
  }

  async function downloadOutput(address, output, destination, { signal } = {}) {
    const file = outputFile(output)
    if (!file || typeof destination !== 'string' || !isAbsolute(destination)) {
      throw problem('invalid_output', 'ComfyUI returned an invalid output file reference.')
    }
    const temp = join(dirname(destination), `.momo-comfy-${randomUUID()}.part`)
    const handle = await open(temp, 'wx', 0o600)
    try {
      const response = await request(address, `/view?${new URLSearchParams(file)}`, { signal }, 5 * 60_000)
      const declaredSize = response.headers.get('content-length')
      if (!response.body || (declaredSize !== null && Number(declaredSize) > MAX_OUTPUT)) {
        await response.body?.cancel().catch(() => {})
        throw problem('output_too_large', 'This ComfyUI output exceeds the transfer size limit.')
      }
      let bytes = 0
      for await (const chunk of response.body) {
        if (bytes + chunk.length > MAX_OUTPUT) {
          throw problem('output_too_large', 'This ComfyUI output exceeds the transfer size limit.')
        }
        let offset = 0
        while (offset < chunk.length) {
          const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset)
          if (bytesWritten === 0) throw problem('output_write_failed', 'The ComfyUI output could not be saved.')
          offset += bytesWritten
        }
        bytes += chunk.length
      }
      if (bytes === 0 || (declaredSize !== null && !response.headers.has('content-encoding') && bytes !== Number(declaredSize))) {
        throw problem('output_incomplete', 'ComfyUI sent an incomplete output file.')
      }
      await handle.sync()
      await handle.close()
      try {
        await link(temp, destination)
      } catch (error) {
        // Some external and network filesystems cannot create hard links.
        if (!['ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EPERM', 'ENOSYS'].includes(error.code)) throw error
        await copyFile(temp, destination, constants.COPYFILE_EXCL)
      }
      return { bytes }
    } finally {
      await handle.close().catch(() => {})
      await rm(temp, { force: true }).catch(() => {})
    }
  }

  return {
    stats, catalog, listModels, listWorkflows, readWorkflow, job, findJob, watch, cancel, uploadImage, downloadOutput,
    compile: options => execute(options, false),
    submit: options => execute(options, true),
  }
}
