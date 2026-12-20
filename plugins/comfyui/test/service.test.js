import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createComfyService } from '../host/service.js'
import { checkLocalNodes, graphFields, matchingWorkflows } from '../host/workflows.js'
import { createComfyJobs } from '../host/jobs.js'
import { openComfyStore } from '../host/store.js'

const canvas = { nodes: [{ id: 1, type: 'EmptyImage' }], links: [] }
const graph = { 1: { class_type: 'EmptyImage', inputs: { width: 64 } }, 2: { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'ComfyUI' } } }
const catalog = { EmptyImage: { input: { required: { width: ['INT', { min: 1, max: 512 }] } } }, SaveImage: {} }
const subjects = { projects: [{ id: 'project-a' }, { id: 'project-b' }], bots: [{ id: 'bot-a' }], rooms: [{ id: 'room-a' }, { id: 'room-b' }] }
const source = { sessionId: 'agent-a', projectId: 'project-a' }
const by = (owner, callId) => ({ owner, callId, signal: AbortSignal.timeout(5_000) })

async function until(read, accepted) {
  for (let i = 0; i < 80; i += 1) {
    const output = await read()
    if (accepted(output)) return output
    await sleep(15)
  }
  assert.fail('The ComfyUI task did not reach the expected state.')
}

async function setup(t, nodeCatalog = catalog) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'comfy-service-')))
  const root = join(base, 'workspace')
  await mkdir(root)
  const dir = join(base, 'state')
  const prompts = new Map()
  const calls = []
  const runtimeCalls = []
  const deliveries = []
  const destinations = [
    { source: { ...source, sessionId: 'agent-a' }, id: 'agent-a', kind: 'agent', label: 'Project A' },
    { source: { sessionId: 'bot-chat-a', botId: 'bot-a' }, id: 'bot-chat-a', kind: 'bot', label: 'Portrait Bot' },
    { source: { sessionId: 'room-session-a', roomId: 'room-a', botId: 'bot-a' }, id: JSON.stringify(['room-a', 'bot-a']),
      sessionId: 'room-session-a', kind: 'room', label: 'Team', description: 'Portrait Bot' },
    { source: { ...source, sessionId: 'agent-b', projectId: 'project-b' }, id: 'agent-b', kind: 'agent', label: 'Project B' },
  ]
  let lost = false
  let revoked = false
  let enter
  let service
  let managed = { state: 'missing' }
  let activeTab = null
  let onStart
  let deliveryBlocked = false
  const remote = [{ filename: 'result.png', subfolder: '', type: 'output' }]
  const runner = {
    stats: async () => ({ version: '0.47.5', devices: [{ type: 'cpu' }] }),
    catalog: async () => nodeCatalog,
    listWorkflows: async () => [{ name: 'Catalog', path: 'workflows/Sub/Catalog.json' }],
    readWorkflow: async () => canvas,
    compile: async () => structuredClone(graph),
    async submit({ address, graph: value, clientId }) {
      const promptId = randomUUID()
      calls.push({ address: address.url, value, clientId, promptId })
      prompts.set(promptId, { clientId, status: 'queued' })
      if (lost) throw Object.assign(new Error('Connection dropped'), { comfyError: true, submissionUnknown: true })
      return { promptId }
    },
    findJob: async (_address, clientId) => [...prompts].find(([, job]) => job.clientId === clientId)?.[0],
    job: async (_address, promptId) => ({ status: prompts.get(promptId)?.status ?? 'unknown', outputs: remote }),
    cancel: async (_address, promptId) => {
      prompts.delete(promptId)
      return { supported: true, cancelled: true }
    },
    async downloadOutput(_address, _item, path) {
      await writeFile(path, 'result', { flag: 'wx' })
      return { bytes: 6 }
    },
  }
  const options = {
    dir, runner, pollMs: 20,
    session: {
      assertWritable: async () => {},
      subjects: async () => subjects,
      authorized: () => !revoked,
      handoffAuthorized: () => !revoked,
      handoffDestinations: async () => destinations,
      fromExecution: exec => exec.owner,
      directRequest: async exec => !exec.background,
      rootsFor: async () => [{ path: root, primary: true }],
      async deliver(job) {
        if (deliveryBlocked) throw new Error('The conversation is unavailable.')
        deliveries.push(job)
        if (enter) await enter
      },
    },
    invokeRuntime: async action => {
      runtimeCalls.push(action)
      if (action === 'managedWorkflow') return activeTab
      if (action === 'startManaged') onStart?.()
      return action === 'cliCommand' ? { executable: '/opt/comfy' } : { cli: { state: 'ready' }, managed }
    },
  }
  const admin = (action, body = {}) => service.adminAction({ action, ...body })
  const model = (action, body, exec) => service.modelAction(action, body, exec)
  service = createComfyService(options)
  t.after(async () => { await service.close(); await rm(base, { recursive: true, force: true }) })
  return {
    admin, model, calls, runtimeCalls, deliveries, root, runner,
    makeLost() { lost = true },
    revoke() { revoked = true },
    startManaged(generation, port = 8190) { managed = { state: 'running', installed: true, generation, version: '0.47.5', address: `http://127.0.0.1:${port}` } },
    stopManaged() { managed = { state: 'stopped', installed: true }; prompts.clear() },
    whenStarting(callback) { onStart = callback },
    showTab(value) { activeTab = value },
    blockPublishingResult(value) { deliveryBlocked = value },
    end(promptId) { prompts.get(promptId).status = 'succeeded' },
    blockDelivery(promise) { enter = promise },
    async reopen() { await service.close(); service = createComfyService(options) },
  }
}

test('replacing API JSON can restore the original graph without creating duplicate revisions', async t => {
  const app = await setup(t)
  await app.admin('enable')
  const instance = await app.admin('connect', { url: '127.0.0.1:8188' })
  const [first] = await app.admin('import', { instanceId: instance.id, graph })
  const replacement = structuredClone(graph)
  replacement[1].inputs.width = 120
  const [second] = await app.admin('import', { workflowId: first.id, graph: replacement })
  assert.equal(second.bindings[0].default, 120)
  const [restored] = await app.admin('import', { workflowId: first.id, graph })
  assert.equal(restored.revision, second.revision + 1)
  assert.equal(restored.bindings[0].default, 64)
  const [repeat] = await app.admin('import', { workflowId: first.id, graph })
  assert.equal(repeat.revision, restored.revision)
  assert.equal(repeat.id, first.id)
})

test('updating from a saved canvas replaces an API override only after a successful conversion', async t => {
  const app = await setup(t)
  await app.admin('enable')
  const instance = await app.admin('connect', { url: '127.0.0.1:8188' })
  const selection = { instanceId: instance.id, paths: ['workflows/Sub/Catalog.json'] }
  const [first] = await app.admin('import', selection)
  const replacement = structuredClone(graph)
  replacement[1].inputs.width = 120
  const [second] = await app.admin('import', { workflowId: first.id, graph: replacement })
  const refresh = revision => app.admin('import', { ...selection, revision })
  const compile = app.runner.compile
  app.runner.compile = async () => { throw new Error('Conversion failed') }
  await assert.rejects(refresh(second.revision), /Conversion failed/)
  assert.equal((await app.admin('status')).workflows[0].bindings[0].default, 120)
  app.runner.compile = compile
  const [restored] = await refresh(second.revision)
  assert.equal(restored.revision, second.revision + 1)
  assert.equal(restored.bindings[0].default, 64)
  const [repeat] = await refresh(restored.revision)
  assert.equal(repeat.revision, restored.revision)
})

test('a confirmed task that disappears is tracked by its original ID until it returns', async t => {
  const app = await setup(t)
  await app.admin('enable')
  const instance = await app.admin('connect', { url: '127.0.0.1:8188' })
  const [workflow] = await app.admin('import', { instanceId: instance.id, graph })
  const check = app.runner.job
  app.runner.job = async () => ({ status: 'unknown' })
  const task = await app.admin('trial', { workflowId: workflow.id })
  const read = async () => (await app.admin('jobs')).find(job => job.id === task.id)
  await until(read, job => job.status === 'recovering')
  await app.reopen()
  app.runner.job = check
  await until(read, job => job.status === 'queued')
  await assert.rejects(app.admin('trial', { workflowId: workflow.id }), /trial is already in progress/)
  app.runner.job = async () => { throw new Error('Temporary disconnection') }
  await until(read, job => job.status === 'recovering')
  app.end(app.calls[0].promptId)
  app.runner.job = check
  await until(read, job => job.status === 'succeeded')
  assert.equal(app.calls.length, 1)
})

test('replays with a different input or workflow cannot return a previous result', async t => {
  const app = await setup(t)
  await app.admin('enable')
  const instance = await app.admin('connect', { url: '127.0.0.1:8188' })
  const [one] = await app.admin('import', { instanceId: instance.id, graph })
  const [two] = await app.admin('import', { instanceId: instance.id, graph })
  const first = { workflowId: one.id, requestId: 'replay', params: { width: 64 } }
  const task = await app.admin('trial', first)
  await until(() => app.calls.length, count => count === 1)
  await app.reopen()
  assert.equal((await app.admin('trial', first)).id, task.id)
  await assert.rejects(app.admin('trial', { ...first, params: { width: 128 } }), { status: 409 })
  await assert.rejects(app.admin('trial', { ...first, workflowId: two.id }), { status: 409 })
  assert.equal(app.calls.length, 1)
})

test('model checks recognize current and legacy dropdowns, including an empty installed model list', () => {
  const prompt = { 1: { class_type: 'Loader', inputs: { ckpt_name: 'expected.safetensors' } } }
  const check = spec => checkLocalNodes(prompt, { Loader: { input: { required: { ckpt_name: spec } } } })
  for (const choices of [[], ['other.safetensors']]) {
    assert.throws(() => check(['COMBO', { options: choices }]), /Missing model/)
    assert.throws(() => check([choices]), /Missing model/)
  }
  check(['COMBO', { options: ['expected.safetensors'] }])
  check(['COMBO', {}])
})

test('a neutral conditioning link respects the negative prompt title and required text rejects blanks', async t => {
  const app = await setup(t, { CLIPTextEncode: {}, ConditioningSetArea: {} })
  await app.admin('enable')
  const instance = await app.admin('connect', { url: '127.0.0.1:8188' })
  const [flow] = await app.admin('import', { instanceId: instance.id, graph: {
    1: { class_type: 'CLIPTextEncode', inputs: { text: '' }, _meta: { title: '反向提示词' } },
    2: { class_type: 'ConditioningSetArea', inputs: { conditioning: ['1', 0] } },
  } })
  assert.equal(flow.bindings[0].name, 'negative_prompt')
  const saved = await app.admin('configure', { workflowId: flow.id, bindings: [{ ...flow.bindings[0], required: true }] })
  assert.equal(matchingWorkflows([saved])[0].parameters[0].hasDefault, false)
  for (const params of [{}, { negative_prompt: '    ' }]) {
    await assert.rejects(app.admin('trial', { workflowId: flow.id, params }), /Provide negative_prompt/)
  }
  assert.equal(app.calls.length, 0)
  await app.admin('trial', { workflowId: flow.id, params: { negative_prompt: 'blur' } })
  await until(() => app.calls.length, count => count === 1)
  assert.equal(app.calls[0].value[1].inputs.text, 'blur')
})

test('idle polling does not reload past trials and older active jobs survive the history display limit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'comfy-poll-'))
  const store = openComfyStore(dir)
  const jobs = createComfyJobs({ dir, store })
  t.after(async () => { await jobs.close(); store.close(); await rm(dir, { recursive: true, force: true }) })
  store.put('workflows', { id: 'flow', revision: 1, lastTrial: { id: '201', status: 'succeeded' } })
  store.createJobs(Array.from({ length: 202 }, (_, i) => ({
    id: String(i), updatedAt: i, workflowId: 'flow', revision: 1, trial: true, status: i ? 'succeeded' : 'preparing',
  })))
  jobs.recover()
  assert.equal(jobs.get('0').status, 'failed')
  assert.equal(jobs.list().length, 200)
  const get = t.mock.method(store, 'get')
  await jobs.tick()
  assert.equal(get.mock.callCount(), 0)
})

test('new workflows identify image roles from links, current board mode, prompts and generation controls', async t => {
  const upload = ['COMBO', { image_upload: true }]
  const app = await setup(t, {
    APIMAXProductBoardUpload: { input: { required: { image: upload, detail_1: upload, detail_2: upload } } },
    EmptyLatentImage: { input: { required: { batch_size: ['INT', { min: 1, max: 4 }] } } },
  })
  await app.admin('enable')
  const instance = await app.admin('connect', { url: '127.0.0.1:8188' })
  const graph = {
    1: { class_type: 'APIMAXProductBoardUpload', inputs: { image: 'saved.png', source_mode: '自动判断', detail_1: 'old.png', detail_2: '', extra_images: '[]' } },
    2: { class_type: 'LoadImage', inputs: { image: 'model.png' } },
    3: { class_type: 'LoadImage', inputs: { image: 'ref.png' }, _meta: { title: '风格参考图' } },
    4: { class_type: 'TryOn', inputs: { garment: ['1', 0], person: ['2', 0], reference: ['3', 0], variation: 7, prompt: 'studio', model: 'v1', api_key: 'placeholder' } },
    5: { class_type: 'CLIPTextEncode', inputs: { text: 'blur' } },
    6: { class_type: 'KSampler', inputs: { negative: ['5', 0], seed: 18, steps: 12 } },
    7: { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
  }
  const [flow] = await app.admin('import', { instanceId: instance.id, graph })
  const params = Object.fromEntries(flow.bindings.map(b => [b.name, b]))
  assert.deepEqual(Object.keys(params).sort(), ['batch_size', 'height', 'model_image', 'negative_prompt', 'product_detail_1', 'product_detail_2', 'product_image', 'prompt', 'reference_image', 'seed', 'variation', 'width'])
  assert.equal(params.model_image.nodeId, '2')
  assert.equal(params.product_image.required, true)
  assert.equal(params.product_detail_1.required, false)
  assert.equal(params.negative_prompt.default, 'blur')
  assert.equal(params.batch_size.max, 4)
  assert.equal(params.variation.default, 7)
  assert.equal(matchingWorkflows([flow], '商品图 模特图')[0].id, flow.id)
  assert.ok(!JSON.stringify(flow).includes('placeholder'))
  await assert.rejects(app.admin('trial', { workflowId: flow.id, params: {} }), /Provide product_image/)
  const edited = await app.admin('configure', { workflowId: flow.id, bindings: [{ ...params.model_image, name: 'person' }] })
  const [again] = await app.admin('import', { workflowId: flow.id, graph })
  assert.deepEqual(again.bindings, edited.bindings)
  await assert.rejects(app.admin('configure', { workflowId: flow.id, revision: flow.revision, bindings: [] }), /changed/)
  const suggested = await app.admin('suggest', { workflowId: flow.id })
  assert.deepEqual(suggested.bindings, flow.bindings)
  assert.deepEqual((await app.admin('status')).workflows[0].bindings, edited.bindings)
})

test('recognition exposes only useful single choices and validates both saved and submitted options', async t => {
  const app = await setup(t, { Edit: { input: { required: {
    resolution: ['COMBO', { options: ['1K', '2K', '4K'] }],
    aspect_ratio: [['1:1', '3:2']], quality: ['COMBO', { options: ['draft', 'final'], multiselect: true }],
    repair_policy: [['快速打样', '完整精修']], face_scope: ['STRING'], composition_policy: ['STRING'],
    garment_details: ['STRING'], variation: ['INT', { min: 0, max: 32 }],
    source_mode: ['COMBO', { options: ['自动判断', '直接使用组图'] }],
    engine: [['internal', 'external']], sampler: ['COMBO', { options: ['sampler-a', 'sampler-b'] }],
  } } } })
  await app.admin('enable')
  const instance = await app.admin('connect', { url: '127.0.0.1:8188' })
  const [flow] = await app.admin('import', { instanceId: instance.id, graph: {
    1: { class_type: 'Edit', inputs: {
      resolution: '2K', aspect_ratio: '1:1', quality: 'final', repair_policy: '快速打样', face_scope: 'auto',
      garment_details: 'linen', composition_policy: 'main', variation: 1, source_mode: '自动判断', engine: 'internal', sampler: 'sampler-b',
    } },
  } })
  assert.deepEqual(flow.bindings.map(b => b.name), ['resolution', 'aspect_ratio', 'repair_policy', 'face_scope', 'garment_details', 'composition_policy', 'variation'])
  assert.ok(!flow.fields.some(field => ['source_mode', 'engine', 'sampler', 'quality'].includes(field.input)))
  const [match] = matchingWorkflows([flow], '清晰度')
  assert.deepEqual(match.parameters[0].choices, ['1K', '2K', '4K'])
  assert.equal(match.parameters[0].default, '2K')
  assert.equal(match.countParameter, undefined)
  assert.ok(!JSON.stringify(match).includes('linen'))
  await assert.rejects(app.admin('configure', { workflowId: flow.id, bindings: [{ ...flow.bindings[0], choices: ['8K'], default: '8K' }] }), /Invalid default/)
  await assert.rejects(app.admin('trial', { workflowId: flow.id, params: { aspect_ratio: '9:16' } }), /Invalid value/)
  await app.admin('trial', { workflowId: flow.id, params: { resolution: '4K', aspect_ratio: '3:2' } })
  await until(() => app.calls.length, count => count === 1)
  assert.equal(app.calls[0].value[1].inputs.resolution, '4K')
  assert.equal(app.calls[0].value[1].inputs.source_mode, '自动判断')
})

test('legacy and direct product boards only require their active image, without reusing optional photos', async t => {
  const upload = ['COMBO', { image_upload: true }]
  const app = await setup(t, {
    APIMAXProductBoardInput: {}, APIMAXProductBoardUpload: { input: { required: { image: upload, detail_1: upload, detail_2: upload } } },
  })
  await app.admin('enable')
  const instance = await app.admin('connect', { url: '127.0.0.1:8188' })
  const graph = {
    1: { class_type: 'APIMAXProductBoardInput', inputs: { source_mode: '散图自动合成', board_image: '', main_image: '', detail_images: '["previous.png"]' } },
    2: { class_type: 'APIMAXProductBoardUpload', inputs: { source_mode: '直接使用组图', image: '', detail_1: '', detail_2: '' } },
    3: { class_type: 'APIMAXProductBoardUpload', inputs: { source_mode: '自动判断', image: '', detail_1: 'previous.png', detail_2: '', extra_images: '["previous.png"]' } },
  }
  const [flow] = await app.admin('import', { instanceId: instance.id, graph })
  assert.deepEqual(flow.bindings.filter(p => p.required).map(p => p.input), ['main_image', 'image', 'image'])
  assert.equal(flow.bindings.filter(p => p.nodeId === '2').length, 1)
  const photo = { name: 'test.png', data: 'YQ==' }
  const params = Object.fromEntries(flow.bindings.filter(p => p.required).map(p => [p.name, photo]))
  app.runner.uploadImage = async () => ({ name: 'new.png' })
  await app.admin('trial', { workflowId: flow.id, params })
  await until(async () => app.calls.length, value => value === 1)
  assert.equal(app.calls[0].value[1].inputs.main_image, 'new.png')
  assert.equal(app.calls[0].value[1].inputs.detail_images, '[]')
  assert.equal(app.calls[0].value[3].inputs.detail_1, '')
  assert.equal(app.calls[0].value[3].inputs.extra_images, '[]')
})

test('batch selection isolates broken files, shares one catalog and never replaces an existing workflow', async t => {
  const app = await setup(t)
  await app.admin('enable')
  const instance = await app.admin('connect', { url: '127.0.0.1:8188' })
  const paths = ['workflows/one.json', 'workflows/broken.json', 'workflows/two.json']
  let catalogs = 0
  app.runner.catalog = async () => { catalogs++; return catalog }
  app.runner.listWorkflows = async () => paths.map(path => ({ path }))
  app.runner.readWorkflow = async (_, path) => path === paths[1] ? {} : canvas
  const add = () => app.admin('addWorkflows', { instanceId: instance.id, paths })
  const result = await add()
  assert.equal(catalogs, 1)
  assert.deepEqual(result.added.map(flow => flow.name), ['one', 'two'])
  assert.deepEqual(result.failed.map(item => item.path), [paths[1]])
  assert.equal(result.added[0].bindings[0].name, 'width')
  app.runner.readWorkflow = async () => graph
  await Promise.all([add(), add()])
  const saved = (await app.admin('status')).workflows
  assert.equal(saved.length, 3)
  assert.ok(saved.every(flow => flow.revision === 1))
})

test('concurrent imports of one canvas compile once and a failed request does not block the queue', async t => {
  const app = await setup(t)
  await app.admin('enable')
  const instance = await app.admin('connect', { url: '127.0.0.1:8188' })
  const selection = { instanceId: instance.id, paths: ['workflows/Sub/Catalog.json'] }
  let compiles = 0
  app.runner.compile = async () => { compiles++; await sleep(10); return graph }
  const [, batch, refresh] = await Promise.all([
    assert.rejects(app.admin('import', { instanceId: instance.id, paths: [] }), /Select up to/),
    app.admin('addWorkflows', selection), app.admin('import', selection),
  ])
  assert.equal(compiles, 1)
  assert.deepEqual(batch.added, refresh)
  assert.equal((await app.admin('status')).workflows.length, 1)
})

test('custom upload slots accept attachments without replacing links or output-file selectors', () => {
  const upload = { image_upload: true, image_folder: 'input' }
  const nodes = {
    ProductBoard: { input: {
      required: {
        image: ['COMBO', upload],
        linked: ['COMBO', upload],
        output: ['COMBO', { image_upload: true, image_folder: 'output' }],
      },
      optional: { detail: [['sample.png'], { image_upload: true }] },
    } },
  }
  const fields = graphFields({
    1: { class_type: 'ProductBoard', inputs: { image: 'saved.png', detail: '', linked: ['2', 0], output: 'last.png' } },
    2: { class_type: 'LoadImage', inputs: { image: 'stock.png' } },
  }, nodes)
  assert.deepEqual(fields.filter(field => field.type === 'image').map(field => [field.nodeId, field.input]),
    [['1', 'image'], ['1', 'detail'], ['2', 'image']])
  assert.ok(fields.every(field => field.input !== 'linked'))
  assert.ok(fields.filter(field => field.type === 'image').every(field => !Object.hasOwn(field, 'default')))
})

test('refreshing an existing workflow recognizes custom upload fields without losing its saved bindings', async t => {
  const nodes = {}
  const app = await setup(t, nodes)
  await app.admin('enable')
  const instance = await app.admin('connect', { url: '127.0.0.1:8188' })
  const graph = { 1: { class_type: 'ProductBoard', inputs: { image: 'saved.png', note: 'Draft' } } }
  const [first] = await app.admin('import', { instanceId: instance.id, graph })
  const saved = await app.admin('configure', { workflowId: first.id, bindings: [
    { name: 'caption', nodeId: '1', input: 'note', type: 'string' },
    { name: 'filename', nodeId: '1', input: 'image', type: 'string' },
  ] })
  nodes.ProductBoard = { input: { required: { image: ['COMBO', { image_upload: true }] } } }
  const [updated] = await app.admin('import', { workflowId: first.id, graph })
  assert.equal(updated.fields.find(field => field.input === 'image').type, 'image')
  assert.equal(updated.revision, saved.revision)
  assert.deepEqual(updated.bindings, saved.bindings)
  const kept = await app.admin('configure', { workflowId: updated.id, bindings: saved.bindings })
  assert.equal(kept.revision, saved.revision)
  const configured = await app.admin('configure', { workflowId: updated.id, bindings: [
    saved.bindings[0], { name: 'main', nodeId: '1', input: 'image', type: 'image', required: true },
  ] })
  assert.equal(configured.bindings[1].type, 'image')
  await assert.rejects(app.admin('configure', { workflowId: updated.id, bindings: saved.bindings }), /supported input/)
})

async function published(app, {
  managed = false,
  access = { projectIds: ['project-a'], botIds: ['bot-a'], roomIds: ['room-a'] },
} = {}) {
  await app.admin('enable')
  const instance = managed
    ? (await app.admin('status')).instances.find(item => item.id === 'managed')
    : await app.admin('connect', { url: 'http://127.0.0.1:8188' })
  const [workflow] = await app.admin('import', { instanceId: instance.id, paths: ['workflows/Sub/Catalog.json'] })
  assert.equal(workflow.name, 'Catalog')
  assert.equal('graph' in workflow, false)
  const configured = await app.admin('configure', { workflowId: workflow.id, bindings: [{ name: 'width', nodeId: '1', input: 'width', type: 'integer', required: true }] })
  assert.equal(configured.revision, workflow.revision + 1)
  await assert.rejects(app.admin('publish', { workflowId: workflow.id, access }), /successful trial/)
  const trial = await app.admin('trial', { workflowId: workflow.id, params: { width: 77 }, requestId: 'trial-click' })
  assert.equal((await app.admin('trial', { workflowId: workflow.id, params: { width: 77 }, requestId: 'trial-click' })).id, trial.id)
  await until(async () => app.calls.length, value => value === 1)
  app.end(app.calls[0].promptId)
  await until(async () => (await app.admin('status')).workflows[0], value => value.lastTrial?.status === 'succeeded')
  return app.admin('publish', { workflowId: workflow.id, access })
}

test('handoff verifies a saved published workflow and limits choices to authorized Agent and Bot chats', async t => {
  const app = await setup(t)
  const workflow = await published(app)
  const result = await app.admin('handoff', { instanceId: workflow.instanceId, workflowPath: 'workflows/Sub/Catalog.json' })
  assert.equal(result.currentStatus, 'ready')
  assert.deepEqual(result.workflows.map(item => item.id), [workflow.id])
  assert.deepEqual(result.workflows[0].destinationIds.sort(), [JSON.stringify(['room-a', 'bot-a']), 'agent-a', 'bot-chat-a'].sort())
  assert.deepEqual(result.destinations.map(item => item.id).sort(), [JSON.stringify(['room-a', 'bot-a']), 'agent-a', 'bot-chat-a'].sort())
  assert.deepEqual(Object.keys(result.destinations[0]).sort(), ['id', 'kind', 'label'])
  assert.equal(result.destinations.find(item => item.kind === 'room').sessionId, 'room-session-a')
})

test('handoff reports saved workflow changes, unpublished state, and unknown paths without exposing a stale choice', async t => {
  const app = await setup(t)
  const workflow = await published(app)
  const instanceId = workflow.instanceId

  app.runner.readWorkflow = async () => ({ ...canvas, nodes: [{ id: 2, type: 'Updated' }] })
  let result = await app.admin('handoff', { instanceId, workflowPath: 'workflows/Sub/Catalog.json' })
  assert.equal(result.currentStatus, 'changed')
  assert.deepEqual(result.workflows, [])
  assert.deepEqual(result.destinations, [])

  app.runner.readWorkflow = async () => canvas
  await app.admin('unpublish', { workflowId: workflow.id })
  result = await app.admin('handoff', { instanceId, workflowPath: 'workflows/Sub/Catalog.json' })
  assert.equal(result.currentStatus, 'unpublished')
  assert.deepEqual(result.workflows, [])

  const [other] = await app.admin('import', { instanceId, name: 'Other', graph })
  await app.admin('configure', { workflowId: other.id, bindings: [
    { name: 'width', nodeId: '1', input: 'width', type: 'integer', required: true },
  ] })
  await app.admin('trial', { workflowId: other.id, params: { width: 77 } })
  await until(async () => app.calls.length, count => count === 2)
  app.end(app.calls[1].promptId)
  await until(async () => (await app.admin('status')).workflows.find(item => item.id === other.id),
    item => item.lastTrial?.status === 'succeeded')
  await app.admin('publish', { workflowId: other.id, access: { projectIds: ['project-a'], botIds: [], roomIds: [] } })
  result = await app.admin('handoff', { instanceId, workflowPath: 'workflows/not-registered.json' })
  assert.equal(result.currentStatus, 'unregistered')
  assert.deepEqual(result.workflows.map(item => item.id), [other.id])
  await assert.rejects(app.admin('handoff', { instanceId, workflowPath: '../outside.json' }), /saved ComfyUI JSON workflow/)
})

test('workflow search respects access and a requested image count uses one native batch only', async t => {
  const app = await setup(t, { EmptyLatentImage: { input: { required: { batch_size: ['INT', { min: 1, max: 4 }] } } } })
  await app.admin('enable')
  const instance = await app.admin('connect', { url: '127.0.0.1:8188' })
  const [flow] = await app.admin('import', { instanceId: instance.id, name: 'Studio · 单张服装换款', graph: {
    1: { class_type: 'EmptyLatentImage', inputs: { batch_size: 1 } },
  } })
  const selector = { workflowId: flow.id, revision: flow.revision }
  const trial = await app.admin('trial', selector)
  await until(async () => app.calls.length, value => value === 1)
  app.end(app.calls[0].promptId)
  const tested = await until(async () => (await app.admin('status')).workflows[0], value => value.lastTrial?.status === 'succeeded')
  assert.equal(tested.lastTrial.id, trial.id)
  assert.ok(tested.previewUrl)
  await app.admin('publish', { ...selector, access: { projectIds: ['project-a'] } })
  const query = { query: 'ＳＴＵＤＩＯ 换款' }
  assert.deepEqual(await app.model('list', query, by({ ...source, projectId: 'project-b' }, 'q1')), [])
  assert.deepEqual(await app.model('list', { query: 'background' }, by(source, 'q2')), [])
  const [match] = await app.model('list', query, by(source, 'q3'))
  assert.deepEqual(await app.model('list', { query: flow.id }, by(source, 'q4')), [match])
  assert.deepEqual(await app.model('list', { query: flow.id }, by({ ...source, projectId: 'project-b' }, 'q5')), [])
  assert.equal(match.countParameter, 'batch_size')
  assert.equal(match.parameters[0].max, 4)
  await assert.rejects(app.model('run', { ...selector, outputCount: 5 }, by(source, 'large')), /Invalid value/)
  await assert.rejects(app.model('run', { ...selector, outputCount: 3, params: { batch_size: 2 } }, by(source, 'conflict')), /count/)
  const pending = app.model('run', { ...selector, outputCount: 3 }, by(source, 'three'))
  await until(async () => app.calls.length, value => value === 2)
  assert.equal(app.calls[1].value[1].inputs.batch_size, 3)
  app.end(app.calls[1].promptId)
  assert.equal((await pending).status, 'succeeded')
  assert.equal(app.calls.length, 2)
})

test('separate variations require a publishing limit, validate the whole request and survive replays', async t => {
  const app = await setup(t, { Edit: { input: { required: { variation: ['INT', { min: 0, max: 10 }] } } } })
  await app.admin('enable')
  const instance = await app.admin('connect', { url: '127.0.0.1:8188' })
  const edit = { class_type: 'Edit', inputs: { variation: 4 } }
  const add = async graph => (await app.admin('import', { instanceId: instance.id, graph }))[0]
  const flow = await add({ 1: edit })
  assert.equal(flow.variationParameter, 'variation')
  for (const node of [edit, { class_type: 'APIMAXFolderBatchResumable', inputs: {} }, { class_type: 'EmptyLatentImage', inputs: { batch_size: 1 } }]) {
    const other = await add({ 1: edit, 2: node })
    assert.equal(other.variationParameter, undefined)
  }
  const selector = { workflowId: flow.id, revision: flow.revision }
  await app.admin('trial', selector)
  await until(() => app.calls.length, count => count === 1)
  app.end(app.calls[0].promptId)
  await until(() => app.admin('jobs'), jobs => jobs[0].status === 'succeeded')
  const publish = maxRuns => app.admin('publish', { ...selector, maxRuns, access: { projectIds: ['project-a'] } })
  await publish()
  const request = { ...selector, outputCount: 3 }
  await assert.rejects(app.model('run', request, by(source, 'unapproved')), /separate runs/)
  await assert.rejects(publish(17), /limit/)
  await publish(3)
  const [match] = await app.model('list', {}, by(source, 'available'))
  assert.equal(match.maxRuns, 3)
  assert.equal(match.variationParameter, 'variation')
  await assert.rejects(app.model('run', { ...request, outputCount: 4 }, by(source, 'over-limit')), /separate runs/)
  await assert.rejects(app.model('run', { ...request, params: { variation: 9 } }, by(source, 'invalid-end')), /Invalid value/)
  assert.equal((await app.admin('jobs')).length, 1)
  const run = () => app.model('run', request, by(source, 'one-logical-call'))
  const pending = Promise.all([run(), run()])
  await until(() => app.calls.length, count => count === 4)
  assert.deepEqual(app.calls.slice(1).map(call => call.value[1].inputs.variation), [4, 5, 6])
  for (const call of app.calls.slice(1)) app.end(call.promptId)
  const [first, second] = await pending
  assert.deepEqual(first.jobs.map(job => job.runIndex), [1, 2, 3])
  assert.ok(first.jobs.every(job => job.status === 'succeeded' && job.runCount === 3))
  assert.deepEqual(second.jobs.map(job => job.id), first.jobs.map(job => job.id))
  assert.equal(app.deliveries.length, 3)
  await app.reopen()
  assert.deepEqual((await run()).jobs.map(job => job.id), first.jobs.map(job => job.id))
  assert.equal(app.calls.length, 4)
  await publish(1)
  await assert.rejects(app.model('run', request, by(source, 'reduced')), /separate runs/)
  await publish(3)
  app.makeLost()
  const uncertain = app.model('run', request, by(source, 'lost-reply'))
  await until(() => app.calls.length, count => count >= 5)
  app.end(app.calls[4].promptId)
  assert.deepEqual((await uncertain).jobs.map(job => job.status), ['succeeded', 'cancelled', 'cancelled'])
  assert.equal(app.calls.length, 5, 'an unconfirmed submission must stop the remaining runs')
})

test('trial, publish, deduplicated Agent run and authorized delivery survive restart', async t => {
  const app = await setup(t)
  assert.equal((await app.admin('status')).enabled, false)
  await assert.rejects(app.admin('connect', { url: 'http://127.0.0.1:8188' }), /Enable/)
  const workflow = await published(app)
  assert.equal(app.calls[0].value[1].inputs.width, 77)
  assert.deepEqual(await app.model('list', {}, by({ ...source, projectId: 'project-b' }, 'list')), [])
  const input = { workflowId: workflow.id, revision: workflow.revision, params: { width: 128 } }
  await assert.rejects(app.model('run', { ...input, outputCount: 3 }, by(source, 'ambiguous')), /batch/)
  const exec = by(source, 'call-from-agent')
  const first = app.model('run', input, exec)
  const duplicate = app.model('run', input, exec)
  await until(async () => app.calls.length, value => value === 2)
  app.end(app.calls[1].promptId)
  const [one, two] = await Promise.all([first, duplicate])
  assert.equal(one.id, two.id)
  assert.equal(one.status, 'succeeded')
  assert.equal(app.deliveries.length, 1)
  assert.equal(app.calls[1].value[1].inputs.width, 128)
  assert.equal(await readFile(join(app.root, 'MoMo-ComfyUI-' + one.id, one.outputs[0].name), 'utf8'), 'result')
  await app.reopen()
  assert.equal((await app.model('run', input, exec)).id, one.id)
  assert.equal(app.calls.length, 2)
  await assert.rejects(app.model('job', { jobId: one.id }, by({ ...source, sessionId: 'agent-b' }, 'other')), /unavailable/)
  await app.admin('unpublish', { workflowId: workflow.id })
  await assert.rejects(app.model('job', { jobId: one.id }, exec), /unavailable/)
})

test('lost acknowledgement recovers by client ID, group access requires both grants and queued cancel is reflected', async t => {
  const app = await setup(t)
  const workflow = await published(app)
  const room = { sessionId: 'bot-room-a', roomId: 'room-a', botId: 'bot-a' }
  assert.equal((await app.model('list', {}, by(room, 'list'))).length, 1)
  for (const other of [{ ...room, roomId: 'room-b' }, { ...room, botId: 'bot-b' }]) {
    assert.deepEqual(await app.model('list', {}, by(other, 'list')), [])
  }
  app.makeLost()
  const request = app.model('run', { workflowId: workflow.id, revision: workflow.revision }, by(room, 'call-from-room'))
  const found = await until(() => app.admin('jobs'), jobs => jobs.some(job => job.source.roomId && job.status === 'queued'))
  const task = found.find(job => job.source.roomId)
  await assert.rejects(app.model('cancel', { jobId: task.id }, by({ ...room, sessionId: 'bot-room-b' }, 'cancel-other')), /unavailable/)
  assert.equal((await app.model('cancel', { jobId: task.id }, by(room, 'cancel'))).status, 'cancelled')
  assert.equal((await request).status, 'cancelled')
  assert.equal(app.calls.length, 2)
})

test('direct chats discover the built-in engine on demand and never fall back to a saved Desktop connection', async t => {
  const app = await setup(t)
  await app.admin('enable')
  await app.admin('connect', { url: '127.0.0.1:8188' })
  const connect = (body = {}) => app.model('connectBuiltin', body, by(source, 'inspect'))
  const seen = []
  app.runner.listWorkflows = async instance => {
    seen.push(instance.url)
    return [
      { path: 'workflows/商品/换装.json' }, { path: 'workflows/Sample.json' },
      { path: 'workflows/../outside.json' }, { path: 'workflows/.index.json' },
      ...Array.from({ length: 52 }, (_, index) => ({ path: `workflows/Demo-${index}.json` })),
    ]
  }
  assert.equal((await connect()).state, 'missing')
  app.stopManaged()
  assert.equal((await connect({ start: false })).state, 'stopped')
  assert.ok(!app.runtimeCalls.includes('startManaged'))
  app.whenStarting(() => app.startManaged('first', 47842))
  app.showTab({ name: '单张换装', path: 'workflows/商品/换装.json', modified: true, nodeCount: 6, widgets: ['private'] })
  const first = await connect({ url: '127.0.0.1:8188', instanceId: 'external' })
  assert.equal(first.connected, true)
  assert.equal(first.instance, 'managed')
  assert.equal(first.publishedForThisChat.total, 0)
  assert.equal(first.editorStatus, 'read')
  assert.deepEqual(first.activeWorkflow, { name: '单张换装', modified: true, temporary: false, nodeCount: 6 })
  assert.equal(first.savedWorkflows.total, 54)
  assert.equal(first.savedWorkflows.names.length, 50)
  assert.doesNotMatch(JSON.stringify(first), /workflows\/|127\.0\.0\.1|private|generation/u)
  assert.equal((await connect({ offset: first.savedWorkflows.nextOffset })).savedWorkflows.names.length, 4)
  app.startManaged('second', 49222)
  assert.deepEqual((await connect({ query: 'ＳＡＭＰＬＥ' })).savedWorkflows.names, ['Sample'])
  assert.deepEqual(seen, ['http://127.0.0.1:47842', 'http://127.0.0.1:47842', 'http://127.0.0.1:49222'])
  assert.ok(!app.runtimeCalls.includes('externalCandidates'))
  assert.deepEqual(await app.admin('jobs'), [])
  assert.deepEqual((await app.admin('status')).workflows, [])
  await assert.rejects(connect({ offset: -1 }), { status: 400 })
})

test('built-in connections distinguish editor availability from engine and directory status', async t => {
  const app = await setup(t)
  await app.admin('enable')
  const connect = () => app.model('connectBuiltin', {}, by(source, 'inspect'))
  app.stopManaged()
  app.whenStarting(() => { throw new Error('private diagnostics') })
  await assert.rejects(connect(), /could not start/)
  app.startManaged('one')
  app.runner.listWorkflows = async () => []
  for (const status of ['editor_not_open', 'editor_loading']) {
    app.showTab({ status })
    const result = await connect()
    assert.equal(result.editorStatus, status)
    assert.equal(result.activeWorkflow, null)
    assert.deepEqual(result.savedWorkflows, { total: 0, names: [] })
  }
  app.showTab(null)
  app.runner.listWorkflows = async () => { throw new Error('private diagnostics') }
  const result = await connect()
  assert.equal(result.connected, true)
  assert.equal(result.editorStatus, 'unavailable')
  assert.equal(result.savedWorkflows, null)
  assert.match(result.catalogError, /could not be read/u)
  app.runner.stats = async () => { throw new Error('private diagnostics') }
  await assert.rejects(connect(), /did not pass its connection check/)
})

test('direct chats inspect a single saved built-in workflow with the editor closed', async t => {
  const app = await setup(t)
  await app.admin('enable')
  app.startManaged('original')
  app.showTab({ status: 'editor_not_open' })
  const picked = { path: 'workflows/Nested/商品图.json' }
  app.runner.listWorkflows = async () => [picked]
  let reads = 0
  app.runner.readWorkflow = async (instance, path) => {
    assert.equal(instance.id, 'managed')
    assert.equal(path, picked.path)
    reads++
    return { nodes: [
      { id: 1, type: 'CustomLoader', title: 'private title', widgets_values: ['private prompt'] },
      { id: 2, type: 'CustomSampler', inputs: [
        { name: 'image', type: 'IMAGE' },
        { name: 'steps', type: 'INT', widget: { name: 'steps' } },
        { name: 'api_key', type: 'STRING' },
      ] },
    ], links: [[1, 1, 0, 2, 0, 'IMAGE']] }
  }
  const inspect = (name, owner = source) => app.model('connectBuiltin', { workflowName: name }, by(owner, 'inspect'))
  const result = await inspect('商品图')
  assert.equal(result.editorStatus, 'editor_not_open')
  assert.equal(result.publishedForThisChat.total, 0)
  assert.equal(result.savedWorkflow.name, '商品图')
  assert.equal(result.savedWorkflow.nodeCount, 2)
  assert.deepEqual(result.savedWorkflow.links, [{ from: '1', fromSlot: 0, to: '2', toSlot: 0 }])
  assert.deepEqual(result.savedWorkflow.nodes[1].inputs, [
    { name: 'image', slot: 0, type: 'IMAGE' }, { name: 'steps', slot: 1, type: 'INT', widget: 'steps' },
  ])
  assert.doesNotMatch(JSON.stringify(result), /private|api_key|Nested/u)
  await assert.rejects(inspect(picked.path), { status: 400 })
  await assert.rejects(inspect('其他工作流'), { status: 404 })
  await assert.rejects(inspect('商品图', { sessionId: 'room-chat', botId: 'bot-a', roomId: 'room-a' }), { status: 403 })
  app.runner.listWorkflows = async () => [picked, { path: 'workflows/Another/商品图.json' }]
  await assert.rejects(inspect('商品图'), { status: 409 })
  assert.equal(reads, 1)
  app.runner.listWorkflows = async () => [picked]
  app.runner.readWorkflow = async () => { app.startManaged('restart'); return canvas }
  await assert.rejects(inspect('商品图'), { status: 409 })
  app.runner.readWorkflow = async () => { app.revoke(); return canvas }
  await assert.rejects(inspect('商品图'), { status: 403 })
})

test('a restart, loss of access or an indirect request prevents exposing the built-in directory and tab', async t => {
  const app = await setup(t)
  await app.admin('enable')
  app.startManaged('generation-1')
  const inspect = exec => app.model('connectBuiltin', {}, exec)
  await assert.rejects(inspect({ ...by(source, 'schedule'), background: true }), { status: 403 })
  await assert.rejects(inspect(by({ botId: 'bot-a', roomId: 'room-a', sessionId: 'room-chat' }, 'group')), { status: 403 })
  assert.ok(!app.runtimeCalls.includes('managedWorkflow'))
  app.runner.listWorkflows = async () => { app.startManaged('generation-2'); return [] }
  await assert.rejects(inspect(by(source, 'restart')), { status: 409 })
  app.runner.listWorkflows = async () => { app.revoke(); return [] }
  await assert.rejects(inspect(by(source, 'revoked')), { status: 403 })
})

test('published workflow access and execution stay pinned to the requested instance across port changes', async t => {
  const app = await setup(t)
  app.startManaged('original')
  const managed = await published(app, { managed: true })
  app.showTab({ name: 'Catalog', path: managed.sourcePath, temporary: false })
  const external = await app.admin('connect', { url: '127.0.0.1:8188' })
  const [other] = await app.admin('import', { instanceId: external.id, graph, name: managed.name })
  await app.admin('trial', { workflowId: other.id })
  await until(() => app.calls.length, count => count === 2)
  app.end(app.calls[1].promptId)
  await until(async () => (await app.admin('status')).workflows.find(item => item.id === other.id), w => w.lastTrial?.status === 'succeeded')
  await app.admin('publish', { workflowId: other.id, access: { projectIds: [source.projectId] } })
  const inspect = owner => app.model('connectBuiltin', {}, by(owner, 'inspect'))
  const denied = await inspect({ ...source, projectId: 'project-b' })
  assert.doesNotMatch(JSON.stringify(denied), /Catalog/u)
  assert.equal(denied.activeWorkflow, null)
  assert.equal(denied.editorStatus, 'unavailable')
  await assert.rejects(app.model('connectBuiltin', { workflowName: 'Catalog' }, by({ ...source, projectId: 'project-b' }, 'hidden')), { status: 404 })
  const allowed = await inspect(source)
  assert.deepEqual(allowed.publishedForThisChat.workflows.map(item => item.id), [managed.id])
  for (const [instance, flow] of [['managed', managed], ['external', other]]) {
    const rows = await app.model('list', { query: 'Catalog', instance }, by(source, 'list'))
    assert.deepEqual(rows.map(item => [item.instance, item.id]), [[instance, flow.id]])
  }
  await assert.rejects(app.model('run', { instance: 'managed', workflowId: other.id, revision: other.revision }, by(source, 'mismatch')), { status: 409 })
  app.startManaged('new', 49781)
  const task = app.model('run', { instance: 'managed', workflowId: managed.id, revision: managed.revision }, by(source, 'run'))
  await until(() => app.calls.length, count => count === 3)
  assert.equal(app.calls[2].address, 'http://127.0.0.1:49781')
  app.end(app.calls[2].promptId)
  assert.equal((await task).status, 'succeeded')
  await app.admin('unpublish', { workflowId: managed.id })
  assert.doesNotMatch(JSON.stringify(await inspect(source)), /Catalog/u)
})

test('the editor starts and registers a managed installation before returning its active address', async t => {
  const app = await setup(t)
  assert.deepEqual((await app.admin('enable')).instances, [])
  app.startManaged('editor-generation')
  assert.deepEqual(await app.admin('editorTarget', { instanceId: 'managed' }), {
    instanceId: 'managed', kind: 'managed', url: 'http://127.0.0.1:8190', user: undefined, generation: 'editor-generation',
  })
  assert.deepEqual((await app.admin('status')).instances.map(item => item.id), ['managed'])
  app.stopManaged()
  await assert.rejects(app.admin('editorTarget', { instanceId: 'managed' }), /Start the MoMo-managed ComfyUI instance/u)
})

test('the runtime page can resume the default managed download', async t => {
  const app = await setup(t)
  await app.admin('enable')
  await app.admin('runtime', { operation: 'installManagedDefault' })
  assert.equal(app.runtimeCalls.at(-1), 'installManagedDefault')
})

test('managed status checks engine metadata once per process even when the package version differs', async t => {
  const app = await setup(t)
  let probes = 0
  app.runner.stats = async () => ({ version: '0.47.5-core', devices: [{ type: `device-${++probes}` }] })
  app.startManaged('generation-1')
  await app.admin('enable')
  const info = async () => (await app.admin('status')).instances[0]
  assert.equal((await info()).device, 'device-1')
  app.startManaged('generation-2')
  assert.equal((await info()).device, 'device-2')
  assert.equal((await info()).device, 'device-2')
  assert.equal(probes, 2)
})

test('a late managed probe cannot register a stopped engine', async t => {
  const app = await setup(t)
  await app.admin('enable')
  app.startManaged('generation-1')
  const started = Promise.withResolvers()
  const response = Promise.withResolvers()
  app.runner.stats = () => { started.resolve(); return response.promise }
  const status = app.admin('status')
  await started.promise
  app.stopManaged()
  response.resolve({ version: '0.47.5', devices: [] })
  await status
  assert.deepEqual((await app.admin('status')).instances, [])
})

test('a managed process stop settles pending work and a saved result can still be delivered', async t => {
  const app = await setup(t)
  app.startManaged('generation-1')
  const workflow = await published(app, { managed: true })
  const input = { workflowId: workflow.id, revision: workflow.revision }
  app.blockPublishingResult(true)
  const saved = app.model('run', input, by(source, 'saved'))
  await until(async () => app.calls.length, value => value === 2)
  app.end(app.calls[1].promptId)
  const savedTask = await saved
  assert.equal(savedTask.status, 'delivery_failed')
  assert.equal(savedTask.outputs.length, 1)

  const pending = app.model('run', input, by(source, 'interrupted'))
  await until(async () => app.calls.length, value => value === 3)
  app.stopManaged()
  const task = await pending
  assert.equal(task.status, 'failed')
  assert.match(task.error, /managed ComfyUI instance stopped/)
  assert.equal(app.calls.length, 3)

  await app.reopen()
  app.blockPublishingResult(false)
  await app.admin('retryDelivery', { jobId: savedTask.id })
  await until(() => app.admin('jobs'), jobs => jobs.some(job => job.id === savedTask.id && job.status === 'succeeded'))
  assert.deepEqual(app.deliveries.map(item => item.id), [savedTask.id])

  app.startManaged('generation-2')
  const restarted = app.model('run', input, by(source, 'after-restart'))
  await until(async () => app.calls.length, value => value === 4)
  app.startManaged('generation-3')
  assert.match((await restarted).error, /managed ComfyUI instance stopped/)
})

test('delivery never reuses a different file of the same size at its destination', async t => {
  const app = await setup(t)
  const workflow = await published(app)
  const request = app.model('run', { workflowId: workflow.id, revision: workflow.revision }, by(source, 'replaced-output'))
  const jobs = await until(() => app.admin('jobs'), items => items.some(job => job.source.sessionId && job.status === 'queued'))
  const queued = jobs.find(job => job.source.sessionId)
  const outputDir = join(app.root, 'MoMo-ComfyUI-' + queued.id)
  await mkdir(outputDir)
  const path = join(outputDir, '1-result.png')
  await writeFile(path, 'edited')
  app.end(app.calls.at(-1).promptId)

  const failed = await request
  assert.equal(failed.status, 'delivery_failed')
  assert.match(failed.error, /different file/)
  assert.equal(await readFile(path, 'utf8'), 'edited')
  assert.equal(app.deliveries.length, 0)

  await writeFile(path, 'result')
  await app.admin('retryDelivery', { jobId: failed.id })
  await until(() => app.admin('jobs'), items => items.some(job => job.id === failed.id && job.status === 'succeeded'))
  assert.deepEqual(app.deliveries.map(item => item.id), [failed.id])
})
