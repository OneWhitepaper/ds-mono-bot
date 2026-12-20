import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { setTimeout as pause } from 'node:timers/promises'
import sharp from 'sharp'
import { modelsFor } from '../../ds-bot/src/client/agent-routes.js'

const app = fileURLToPath(new URL('../', import.meta.url))
const packageDir = fileURLToPath(new URL('../../plugins/comfyui/', import.meta.url))
const runtime = { cli: { state: 'ready', version: '1.30.0' }, managed: { state: 'unavailable' } }
const pin = 'momo-comfyui-local'

async function until(check, message, stop = () => false) {
  for (let i = 0; i < 120 && !stop(); i++) {
    const result = await check()
    if (result) return result
    await pause(100)
  }
  throw new Error(message)
}

async function fixture(t, { withModel = false, onEngine, onModelRequest, onRuntime } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'momo-comfy-host-')))
  const children = []
  let engine
  t.after(async () => {
    for (const { child, exited } of children.reverse()) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
        await exited
      }
    }
    if (engine) {
      engine.closeAllConnections()
      await new Promise(resolve => engine.close(resolve))
    }
    await rm(root, { recursive: true, force: true, maxRetries: 4 })
  })
  const dataDir = join(root, 'data')
  const workspace = join(root, 'workspace')
  const home = join(root, 'home')
  await Promise.all([mkdir(workspace), mkdir(home)])
  const childEnv = {
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, USERPROFILE: home } : {}),
    PATH: process.env.PATH, HOME: home, DSH_HOME: dataDir, DSH_TELEMETRY_DISABLED: '1', DS_BOT_TELEMETRY_DISABLED: '1',
    DS_BOT_PORT: '0', DS_BOT_APP: '1', DS_BOT_WORKSPACE: workspace, DS_BOT_COMFYUI_PACKAGE: packageDir,
  }
  const launch = (args, stdio, env) => {
    const child = spawn(process.execPath, args, { cwd: root, stdio, env: { ...childEnv, ...env } })
    children.push({ child, exited: once(child, 'exit') })
    return child
  }
  const modelLog = join(root, 'mock.jsonl')
  let modelUrl
  const toolResults = new Map()
  if (withModel) {
    const mock = fileURLToPath(new URL('../../ds-bot/dev/mock-llm.mjs', import.meta.url))
    const server = launch([mock], ['ignore', 'pipe', 'ignore'], {
      MOCK_PORT: '0', MOCK_LOG: modelLog, MOCK_DELAY_MS: '20', MOCK_LOG_TOOLS: '1', MOCK_LOG_CHARS: '12000',
    })
    let output = ''
    server.stdout.on('data', chunk => { output += chunk.toString() })
    modelUrl = await until(() => /http:\/\/127\.0\.0\.1:\d+\/v1/u.exec(output)?.[0], 'The mock model did not start.', () => server.exitCode !== null)
  }
  engine = createServer((request, response) => {
    response.setHeader('content-type', 'application/json')
    if (request.url === '/system_stats') {
      response.end(JSON.stringify({ system: { comfyui_version: '0.47.5' }, devices: [{ type: 'cpu' }] }))
    } else if (modelUrl && request.url.startsWith('/v1/')) {
      forwardMock(modelUrl, request, response, toolResults, onModelRequest).catch(() => response.destroy())
    } else if (onEngine) {
      Promise.resolve(onEngine(request, response)).catch(() => response.writeHead(500).end('{}'))
    } else {
      response.writeHead(404)
      response.end('{}')
    }
  }).listen(0, '127.0.0.1')
  await once(engine, 'listening')
  const address = `http://127.0.0.1:${engine.address().port}`
  const modelEnv = modelUrl && { DEEPSEEK_BASE_URL: address + '/v1', DEEPSEEK_API_KEY: 'mock-key' }
  const runtimeActions = []
  const child = launch(['--expose-internals', join(app, 'src', 'host.mjs')], ['ignore', 'ignore', 'pipe', 'ipc'], modelEnv)
  const runtimeCommand = join(root, 'comfy-cli.mjs')
  let ready
  let fatal
  let stopped = false
  let stderr = ''
  child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-1200) })
  child.on('message', message => {
    if (message.type === 'ready') ready = message
    if (message.type === 'fatal') fatal = message
    if (message.type === 'shutdown-complete') stopped = true
    if (message.type !== 'ds-bot:comfyui-runtime') return
    runtimeActions.push(message.action)
    const result = message.action === 'cliCommand'
      ? { executable: process.execPath, args: [runtimeCommand], cwd: root }
      : onRuntime ? onRuntime(message.action, address) : runtime
    child.send({ type: 'ds-bot:comfyui-runtime:response', id: message.id, result })
  })

  await until(() => ready, 'The desktop host did not report readiness.', () => fatal || child.exitCode !== null)
    .catch(() => { throw new Error(fatal?.message ?? stderr) })
  const exchange = await fetch(ready.url, { redirect: 'manual' })
  assert.equal(exchange.status, 303)
  const cookie = exchange.headers.get('set-cookie').split(';')[0]
  const origin = new URL(ready.url).origin
  const route = new URL('/api/momo-comfyui', origin)
  const post = (url, body, headers = { cookie, origin }) => fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
  })
  const action = async (body) => {
    const response = await post(route, body)
    const value = await response.json()
    assert.equal(response.status, 200, value.error)
    return value.data
  }
  const api = async (endpoint, payload = {}) => {
    const response = await post(new URL('/api/bot', origin), { endpoint, payload })
    const result = await response.json()
    assert.equal(result.ok, true, `${endpoint}: ${result.error?.message ?? result.error?.code ?? 'request failed'}`)
    return result.value
  }
  const modelCalls = async () => {
    const content = await readFile(modelLog, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return '' })
    return content.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  }
  const stop = async () => {
    child.send({ type: 'shutdown' })
    await until(() => stopped, 'The desktop host did not report its completed shutdown.', () => fatal || child.exitCode !== null)
    assert.equal((await fetch(route, { signal: AbortSignal.timeout(2000) }).then(response => response.status).catch(() => null)), null)
  }
  return { action, api, address, modelCalls, toolResults, post, route, cookie, runtimeActions, runtimeCommand, stop, root }
}

test('real desktop host admits only its owner and mounts the optional ComfyUI descriptor during one-click installation', { timeout: 90_000 }, async t => {
  const { action, api, address, post, route, cookie, runtimeActions, stop } = await fixture(t)
  const plugin = async () => (await api('plugins-list')).plugins.find(item => item.id === pin)

  assert.equal((await post(route, { action: 'install' }, {})).status, 401)
  assert.equal((await post(route, { action: 'install' }, { cookie, origin: 'https://other.example' })).status, 403)
  assert.deepEqual(runtimeActions, [])
  assert.equal((await action({ action: 'status' })).enabled, false)
  assert.equal((await post(route, { action: 'connect', url: address })).status, 403)
  assert.equal(await plugin(), undefined)
  const installed = await action({ action: 'install' })
  assert.equal(installed.enabled, true)
  assert.equal(installed.runtime.managed.state, 'unavailable')
  assert.ok(runtimeActions.includes('installManagedDefault'))
  await until(async () => (await plugin())?.active, 'The enabled ComfyUI descriptor did not mount.')
  const connected = await action({ action: 'connect', url: address })
  assert.equal(connected.url, address)
  assert.equal(connected.version, '0.47.5')
  assert.equal(connected.kind, 'external')
  assert.equal((await post(route, { action: 'editorTarget', instanceId: connected.id }, {})).status, 401)
  assert.equal((await post(route, { action: 'editorTarget', url: address })).status, 404)
  assert.deepEqual(await action({ action: 'editorTarget', instanceId: connected.id, url: 'http://127.0.0.1:1' }),
    { instanceId: connected.id, kind: 'external', url: address })
  await action({ action: 'disconnect', instanceId: connected.id })
  assert.equal((await post(route, { action: 'editorTarget', instanceId: connected.id })).status, 409)
  assert.ok(runtimeActions.includes('invalidateEditor'))
  assert.deepEqual(await action({ action: 'jobs' }), [])
  assert.equal((await action({ action: 'disable' })).enabled, false)
  await until(async () => !(await plugin()), 'The disabled ComfyUI descriptor remained mounted.')
  await stop()
})

const imageDimensions = [[2, 2], [1, 1], [3, 2], [2, 3]]
const toolConnect = 'comfyui_connect_builtin'
const toolList = 'comfyui_list_workflows'
const toolRun = 'comfyui_run_workflow'

async function readRequest(request) {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  return Buffer.concat(chunks)
}

async function forwardMock(base, request, response, toolResults, onModelRequest) {
  // The scripted smoke model's exact command parser expects a bare user command.
  // Remove DSH's generated notices, leaving tool definitions, results and image blocks intact.
  const clean = value => value.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gu, '')
    .replace(/^Image "[^\n]+" \(sha256:[a-f0-9]{64}\); .*$/gmu, '').trim()
  const isPost = request.method === 'POST'
  const body = isPost ? JSON.parse(await readRequest(request)) : undefined
  for (const message of body?.messages ?? []) {
    if (message.role !== 'user') continue
    if (typeof message.content === 'string') message.content = clean(message.content)
    else if (Array.isArray(message.content)) message.content = message.content.flatMap(block => {
      if (block.type === 'tool_result') toolResults.set(block.tool_use_id, block.content)
      if (block.type !== 'text' || typeof block.text !== 'string') return [block]
      const text = clean(block.text)
      return text ? [{ ...block, text }] : []
    })
  }
  if (body && onModelRequest?.(body, response)) return
  const upstream = await fetch(new URL(request.url, base), {
    method: request.method,
    headers: { 'content-type': 'application/json', 'x-deepseek-harness-session-id': request.headers['x-deepseek-harness-session-id'] ?? '' },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10_000),
  })
  response.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' })
  if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), response)
  else response.end()
}

function fakeEngine(imageBytes) {
  const prompts = new Map()
  const uploads = []
  const nodes = { LoadImage: {}, SaveImage: {} }
  const json = (response, value) => response.end(JSON.stringify(value))
  return {
    prompts, uploads,
    async onEngine(request, response) {
      const { pathname } = new URL(request.url, 'http://127.0.0.1')
      if (pathname === '/object_info') return json(response, nodes)
      if (pathname === '/queue') return json(response, { queue_running: [], queue_pending: [] })
      if (pathname === '/view') return response.writeHead(200, { 'content-type': 'image/png' }).end(imageBytes)
      if (pathname === '/upload/image') {
        const body = await readRequest(request)
        const name = `input-${uploads.length + 1}.png`
        const form = await new Response(body, { headers: { 'content-type': request.headers['content-type'] } }).formData()
        const { width, height } = await sharp(Buffer.from(await form.get('image').arrayBuffer())).metadata()
        uploads.push([width, height])
        return json(response, { name, subfolder: 'momo', type: 'input' })
      }
      if (pathname === '/fixture/submit') {
        const { clientId, graph } = JSON.parse(await readRequest(request))
        const id = 'test-' + clientId
        prompts.set(id, graph)
        return json(response, { id })
      }
      if (pathname.startsWith('/history/')) {
        const id = pathname.slice('/history/'.length)
        if (!prompts.has(id)) return json(response, {})
        return json(response, { [id]: {
          status: { status_str: 'success', completed: true },
          outputs: { 2: { images: [{ filename: 'workflow-output.png', type: 'output' }] } },
        } })
      }
      response.writeHead(404).end('{}')
    },
  }
}

const cliStub = `
  import { readFile } from 'node:fs/promises'
  const args = process.argv.slice(2)
  const value = flag => args[args.indexOf(flag) + 1]
  const clientId = value('--client-id')
  const graph = JSON.parse(await readFile(value('--workflow'), 'utf8'))
  const response = await fetch(process.env.COMFY_LOCAL_URL + '/fixture/submit', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ graph, clientId }),
  })
  const { id } = await response.json()
  console.log(JSON.stringify({ schema: 'envelope/1', ok: true, data: { status: 'queued', client_id: clientId, prompt_id: id } }))
`

test('Agent and Bot chats read the active tab or a saved workflow before publication', { timeout: 90_000 }, async t => {
  let running = false
  let editorOpen = true
  const active = { name: '单张换装-迭代18次', temporary: true, modified: true, nodeCount: 13 }
  const prompts = []
  const { action, api, modelCalls, toolResults, runtimeActions, root, stop } = await fixture(t, {
    withModel: true,
    onRuntime(operation, address) {
      if (operation === 'managedWorkflow') return editorOpen ? active : { status: 'editor_not_open' }
      if (operation === 'startManaged') running = true
      const state = running ? { state: 'running', address, generation: 'sidebar-engine' } : { state: 'stopped' }
      return { ...runtime, managed: { installed: true, ...state } }
    },
    onEngine(request, response) {
      if (request.url === '/v2/userdata?path=workflows') {
        return response.end(JSON.stringify([{ type: 'file', path: 'workflows/服装/商品图.json' }]))
      }
      if (request.url === '/userdata/' + encodeURIComponent('workflows/服装/商品图.json')) {
        return response.end(JSON.stringify({ nodes: [{ id: 1, type: 'EmptyImage' }], links: [] }))
      }
      response.writeHead(404).end('{}')
    },
    onModelRequest(body) {
      if (body.tools?.some(tool => tool.name === toolConnect)) {
        prompts.push(JSON.stringify([body.system, body.messages?.filter(message => message.role === 'system')]).includes(toolConnect))
      }
    },
  })
  await action({ action: 'enable' })
  const roster = await api('state')
  const bot = await api('create-bot', { name: 'Designer', model: 'deepseek-official/deepseek-v4-pro' })
  const { conversation } = await api('bot-conversation-create', { botId: bot.id, title: 'Greeting' })
  const agent = roster.agents?.[0] ?? await api('add-agent')
  const { sessionId } = await api('agent-session', { agentId: agent.id, workDir: join(root, 'workspace') })
  const chats = [sessionId, bot.id, conversation.id]
  const ask = async (chat, args = '') => {
    const before = (await modelCalls()).at(-1)?.id ?? 0
    await api('send', { sessionId: chat, text: `调用 ${toolConnect}${args}` })
    return until(async () => (await modelCalls()).find(item => item.id > before && item.toolNames?.length && (
      item.last?.includes(toolConnect) || item.out?.some(block => block.name === toolConnect || block.text?.includes(`The tool ${toolConnect} is not in my tool list.`))
    )), `Expected a direct ${chat === sessionId ? 'Agent' : 'Bot'} chat turn.`)
  }
  for (const chat of chats) {
    const call = await ask(chat)
    assert.ok(call.toolNames.includes(toolConnect), 'Built-in connection must be available in the very first turn.')
    const index = call.out.findIndex(output => output.name === toolConnect)
    assert.ok(index >= 0)
    const result = await until(() => toolResults.get(`call-${call.id}-${index}`), 'The connection tool did not reply.')
    const text = typeof result === 'string' ? result : result[0].text
    assert.match(text, /"connected":true/u)
    const data = JSON.parse(text)
    assert.equal(data.instance, 'managed')
    assert.deepEqual(data.activeWorkflow, active)
    assert.deepEqual(data.savedWorkflows.names, ['商品图'])
    assert.equal(data.publishedForThisChat.total, 0)
    assert.doesNotMatch(text, /127\.0\.0\.1|workflows\//u)
  }
  editorOpen = false
  for (const chat of [sessionId, bot.id]) {
    const call = await ask(chat, ' {"workflowName":"商品图"}')
    assert.ok(call.toolNames.includes(toolConnect))
    const index = call.out.findIndex(output => output.name === toolConnect)
    assert.ok(index >= 0)
    const result = await until(() => toolResults.get(`call-${call.id}-${index}`), 'The saved workflow tool did not reply.')
    const data = JSON.parse(typeof result === 'string' ? result : result[0].text)
    assert.equal(data.editorStatus, 'editor_not_open')
    assert.equal(data.savedWorkflow.name, '商品图')
    assert.deepEqual(data.savedWorkflow.nodes, [{ id: '1', type: 'EmptyImage', inputs: [] }])
    assert.equal(data.publishedForThisChat.total, 0)
  }
  assert.ok(prompts.length >= chats.length && prompts.every(Boolean), 'All direct conversations should be guided to the sidebar engine.')
  assert.equal(runtimeActions.filter(op => op === 'startManaged').length, 1)
  assert.equal(runtimeActions.filter(op => op === 'managedWorkflow').length, chats.length + 2)
  assert.ok(!runtimeActions.includes('externalCandidates'))
  assert.deepEqual(await action({ action: 'jobs' }), [])
  await action({ action: 'disable' })
  await until(async () => !(await api('plugins-list')).plugins.some(item => item.id === pin), 'Plugin stayed mounted.')
  for (const chat of [sessionId, bot.id]) assert.ok(!(await ask(chat, ' {"start":false}')).toolNames.includes(toolConnect))
  await stop()
})

test('real DSH conversations run published ComfyUI workflows with their own attachments and deliver to the Library', { timeout: 90_000 }, async t => {
  const inputImages = await Promise.all(imageDimensions.map(([width, height]) =>
    sharp({ create: { width, height, channels: 3, background: '#186f91' } }).png().toBuffer()))
  const imageBytes = inputImages[0]
  const engine = fakeEngine(imageBytes)
  const firstRequest = 'Describe the fixture workflow'
  const followUpRequest = 'Set fixture sampler steps to 20'
  const canvasRequests = []
  const onModelRequest = (body, response) => {
    const messages = body.messages?.filter(message => message.role !== 'system') ?? []
    const content = messages.at(-1)?.content
    const lastText = typeof content === 'string' ? content : content?.findLast(block => block.type === 'text')?.text
    if (!lastText?.includes(firstRequest) && !lastText?.includes(followUpRequest)) return false
    canvasRequests.push({ roles: messages.map(message => message.role), prompt: JSON.parse(lastText), model: body.model, maxTokens: body.max_tokens })
    if (!messages.some(message => message.role === 'assistant')) return false
    response.writeHead(400).end(JSON.stringify({
      type: 'error', error: { type: 'invalid_request_error', message: 'The rendered assistant history has no reasoning state.' },
    }))
    return true
  }
  const { action, api, address, modelCalls, toolResults, runtimeCommand, stop, root } = await fixture(t, {
    withModel: true, onEngine: engine.onEngine, onModelRequest,
  })
  await writeFile(runtimeCommand, cliStub)
  await action({ action: 'enable' })
  await api('provider-save', { provider: 'deepseek-official', patch: { models: [
    ...['deepseek-flash', 'deepseek-v4-pro'].map(id => ({ id, contextWindow: 100_000, maxTokens: 8_000, inputModalities: ['text', 'image'] })),
  ] } })
  const roster = await api('state')
  const model = modelsFor(roster.models).find(entry => entry.ref === 'deepseek-official/deepseek-v4-pro')?.ref
  assert.ok(model, 'The mock vision model should be selectable.')
  const deniedBot = roster.bots[0]
  await api('update-bot', { id: deniedBot.id, model })
  const bot = await api('create-bot', { name: 'Studio', model })
  const room = await api('create-room', { name: 'Studio room', members: [bot.id, deniedBot.id], admin: bot.id })
  const deniedRoom = await api('create-room', { name: 'Other room', members: [bot.id, deniedBot.id], admin: bot.id })
  const agent = roster.agents?.[0] ?? await api('add-agent')
  const projectDir = join(root, 'photo projects')
  const deniedDir = join(root, 'other project')
  await Promise.all([mkdir(projectDir), mkdir(deniedDir)])
  const { sessionId: agentChat } = await api('agent-session', { agentId: agent.id, workDir: projectDir })
  const { sessionId: deniedChat } = await api('agent-session', { agentId: agent.id, workDir: deniedDir })
  const { subjects } = await action({ action: 'status' })
  const project = subjects.projects.find(item => item.name === 'photo projects')
  assert.ok(project && subjects.projects.some(item => item.name === 'other project'), 'Both real project workspaces should be in the publishing picker.')
  const instance = await action({ action: 'connect', url: address })
  const targets = await action({ action: 'canvasTargets', instanceId: instance.id })
  assert.ok(targets.bots.some(item => item.id === bot.id && item.name === 'Studio'))
  const canvas = { name: 'Untitled', tabId: 'f2a1e489-aef5-4fe0-ac94-d8c9a9ecf3ba', revision: 'a'.repeat(64), nodes: [
    { id: '1', type: 'KSampler', title: 'Sampler', widgets: [
      { name: 'steps', type: 'number', value: 15, min: 1, max: 40, step: 1 },
      { name: 'token', type: 'string', value: 'private-fixture-value' },
    ] },
  ] }
  const chat = { action: 'canvasChat', instanceId: instance.id, canvas }
  const resolution = { name: 'resolution', type: 'string', label: '清晰度', value: '2K', choices: ['1K', '2K', '4K'] }
  const editNode = { id: '21', type: 'APIMAXAnatomySourceEdit', title: '精修', widgets: [resolution] }
  const ecommerce = { ...chat, canvas: { ...canvas, nodes: [editNode] } }
  const greeting = await action({ ...ecommerce, message: '你好' })
  assert.deepEqual(greeting, { reply: '你好！你想了解这个工作流吗？', changes: [] })
  const question = '现在的清晰度是多少？'
  const conversation = [{ role: 'user', text: '你好' }, { role: 'assistant', text: greeting.reply }]
  const explanation = await action({ ...ecommerce, message: question, history: conversation })
  assert.deepEqual(explanation, { reply: '当前清晰度为 2K。', changes: [] })
  const edit = await action({ ...ecommerce, message: '把清晰度改成 4K', history: [
    ...conversation, { role: 'user', text: question }, { role: 'assistant', text: explanation.reply },
  ] })
  assert.deepEqual(edit.changes, [{ nodeId: '21', widget: 'resolution', value: '4K' }])
  const first = await action({ ...chat, message: firstRequest, botId: bot.id })
  assert.equal(first.reply, 'The fixture workflow is ready for review.')
  assert.deepEqual(first.changes, [])
  const history = [{ role: 'user', text: firstRequest }, { role: 'assistant', text: first.reply }]
  const followUp = await action({ ...chat, message: followUpRequest, history, botId: bot.id })
  const defaultReply = await action({ ...chat, message: followUpRequest })
  for (const reply of [followUp, defaultReply]) {
    assert.equal(reply.reply, 'The fixture workflow is ready for review.')
    assert.deepEqual(reply.changes, [{ nodeId: '1', widget: 'steps', value: 20 }])
  }
  assert.equal(canvasRequests.length, 3)
  assert.deepEqual(canvasRequests[1].roles, ['user'])
  assert.equal(canvasRequests[1].model, 'deepseek-v4-pro')
  assert.equal(canvasRequests[1].maxTokens, 8_000)
  assert.equal(canvasRequests[1].prompt.model, canvasRequests[1].model)
  assert.deepEqual(canvasRequests[1].prompt.history, history)
  assert.equal(canvasRequests[1].prompt.request, followUpRequest)
  const canvasModelCalls = (await modelCalls()).filter(call => call.last?.includes(firstRequest) || call.last?.includes(followUpRequest))
  assert.equal(canvasModelCalls.length, 3)
  for (const call of canvasModelCalls) {
    assert.deepEqual(call.toolNames, [])
    assert.doesNotMatch(call.last, /private-fixture-value|fixture-tab|fixture-revision/u)
  }
  assert.equal(engine.prompts.size, 0, 'Canvas proposals do not queue workflow runs.')
  const [imported] = await action({ action: 'import', instanceId: instance.id, name: 'Studio workflow', graph: {
    1: { class_type: 'LoadImage', inputs: { image: 'fixture.png' }, _meta: { title: '商品图' } },
    2: { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'MoMo' } },
  } })
  const { id, revision } = imported
  assert.deepEqual(imported.bindings.map(binding => binding.name), ['product_image'])
  const image = index => ({ name: 'fixture.png', data: inputImages[index].toString('base64') })
  const trial = await action({ action: 'trial', workflowId: id, params: { product_image: image(0) } })
  const terminal = async predicate => (await action({ action: 'jobs' })).find(job => predicate(job)
    && ['succeeded', 'failed', 'delivery_failed', 'cancelled'].includes(job.status))
  const trialResult = await until(() => terminal(job => job.id === trial.id), 'The trial did not settle.')
  assert.equal(trialResult.status, 'succeeded', trialResult.error)
  await action({ action: 'publish', workflowId: id, access: { projectIds: [project.id], botIds: [bot.id], roomIds: [room.id] } })

  const handoff = await action({ action: 'handoff', instanceId: instance.id, workflowPath: null })
  assert.equal(handoff.currentStatus, null)
  assert.deepEqual(handoff.workflows.map(workflow => workflow.id), [id])
  const destinations = new Map(handoff.destinations.map(destination => [destination.kind, destination]))
  assert.equal(handoff.destinations.length, 3)
  assert.equal(destinations.get('agent')?.id, agentChat)
  assert.equal(destinations.get('agent')?.sessionId, agentChat)
  assert.equal(destinations.get('bot')?.id, bot.id)
  assert.equal(destinations.get('room')?.id, JSON.stringify([room.id, bot.id]))
  assert.equal(destinations.get('room')?.sessionId, room.id)
  assert.equal(engine.prompts.size, 1, 'Opening the handoff starts no workflow runs.')

  const send = async (sessionId, text, { mention = '', imageIndex } = {}) => {
    const before = (await modelCalls()).at(-1)?.id ?? 0
    const images = imageIndex === undefined ? [] : [(await api('stage-image', { ...image(imageIndex), mediaType: 'image/png' })).id]
    await api('send', { sessionId, text: mention + text, images })
    const tool = text.split(' ')[1]
    return until(async () => (await modelCalls()).find(call => call.id > before && call.toolNames?.length > 0 && (
      call.last?.includes(text) || call.out?.some(block => block.name === tool || block.text?.includes(`The tool ${tool} is not in my tool list.`))
    )), `The model did not receive the conversation turn for ${tool}.`)
  }
  const resultFor = (call, tool, target) => {
    const resultId = `call-${call.id}-${call.out.findIndex(output => output.name === tool)}`
    return until(() => toolResults.get(resultId), `${target} did not receive a ${tool} result.`)
  }
  const assertAvailable = async (sessionId, target, options) => {
    const call = await send(sessionId, `调用 ${toolList} {"query":"Studio 商品图"}`, options).catch(error => { throw new Error(`${target}: ${error.message}`) })
    assert.ok(call.toolNames.includes(toolList), `${target} did not advertise its published workflow tool.`)
    assert.ok(call.out.some(output => output.type === 'tool_use' && output.name === toolList), `${target} did not call the workflow list. ${call.out[0]?.text ?? ''}`)
    const result = await resultFor(call, toolList, target)
    assert.ok(JSON.stringify(result).includes('Studio workflow') && JSON.stringify(result).includes(id), `${target} workflow list: ${JSON.stringify(result)}`)
  }
  const selector = JSON.stringify({ workflowId: id, revision, params: { product_image: { attachment: 1 } } })
  const runs = []
  for (const [target, sessionId, options, matches] of [
    ['Agent project', agentChat, {}, job => job.source.sessionId === agentChat && job.source.projectId === project.id],
    ['Bot direct chat', bot.id, {}, job => job.source.botId === bot.id && !job.source.roomId],
    ['Bot group chat', room.id, { mention: '@Studio ' }, job => job.source.botId === bot.id && job.source.roomId === room.id],
  ]) {
    await assertAvailable(sessionId, target, options)
    const call = await send(sessionId, `调用 ${toolRun} ${selector}`, { ...options, imageIndex: runs.length + 1 })
    assert.ok(call.out.some(output => output.type === 'tool_use' && output.name === toolRun), `${target} did not call the requested workflow. ${call.out[0]?.text ?? ''}`)
    const job = await until(() => terminal(matches), `${target} workflow did not reach delivery.`)
    assert.equal(job.status, 'succeeded', `${target}: ${job.error}`)
    assert.equal(job.outputs.length, 1)
    runs.push(job)
  }
  assert.deepEqual(engine.uploads, imageDimensions, 'The trial and three conversations uploaded exactly their distinct current images.')
  assert.equal(engine.prompts.size, 4)

  for (const [target, sessionId, options] of [
    ['other Agent project', deniedChat, {}], ['other Bot', deniedBot.id, {}], ['other group', deniedRoom.id, { mention: '@Studio ' }],
  ]) {
    const listCall = await send(sessionId, `调用 ${toolList}`, options)
    if (listCall.toolNames.includes(toolList)) {
      const list = await resultFor(listCall, toolList, target)
      assert.ok(JSON.stringify(list).includes('[]'), `${target} should receive an empty list.`)
    }
    const runCall = await send(sessionId, `调用 ${toolRun} ${selector}`, { ...options, imageIndex: 0 })
    if (runCall.toolNames.includes(toolRun)) {
      const result = await resultFor(runCall, toolRun, target)
      assert.match(JSON.stringify(result), /Use the latest published version of an available workflow/, `${target} should be denied access.`)
    }
  }
  const originalGroupRun = runs[2]
  await send(room.id, `调用 ${toolRun} ${selector}`, { mention: '@Studio ' })
  const stale = await until(() => terminal(job => job.source.roomId === room.id && job.id !== originalGroupRun.id),
    'The group retry without a current attachment did not settle.')
  assert.equal(stale.status, 'failed')
  assert.match(stale.error, /Attach a PNG, JPEG or WebP image up to 8 MiB to the current message/)
  assert.equal(engine.prompts.size, 4, 'Unauthorized conversations did not submit ComfyUI tasks.')

  const entries = await until(async () => {
    const page = await api('library-list-artifacts', { query: 'workflow-output.png' })
    return !page.loading && page.entries.length >= 3 && page.entries
  }, 'The Library did not index the conversation outputs.')
  assert.equal(entries.length, 3, 'Every conversation should index its result exactly once.')
  assert.deepEqual(new Set(entries.map(entry => entry.source.kind)), new Set(['agent', 'bot', 'room']))
  for (const entry of entries) {
    assert.equal(entry.available, true)
    const file = await api('library-read-artifact', { id: entry.id, source: entry.source })
    assert.equal(file.base64, imageBytes.toString('base64'))
  }
  assert.equal(entries.find(entry => entry.source.kind === 'agent').source.viewSessionId, agentChat)
  assert.equal(entries.find(entry => entry.source.kind === 'bot').source.viewSessionId, runs[1].source.sessionId)
  const groupEntry = entries.find(entry => entry.source.kind === 'room')
  assert.equal(groupEntry.source.viewSessionId, room.id)
  assert.match(groupEntry.source.messageId, /^line:\d+$/u)
  const groupRows = await api('group-rows', { roomId: room.id, from: 1, to: 200 })
  const withFiles = groupRows.rows?.filter(row => row.presented?.length)
  const rows = withFiles?.map(row => ({ roomSeq: row.roomSeq, text: row.text, count: row.presented?.length }))
  assert.deepEqual(rows?.map(row => 'line:' + row.roomSeq), [groupEntry.source.messageId], JSON.stringify(rows))
  assert.equal(originalGroupRun.source.messageId, groupEntry.source.messageId)
  await stop()
})
