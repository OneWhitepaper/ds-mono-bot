import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { comfyCanvas } from '../src/comfyui-canvas.mjs'

const origin = 'http://127.0.0.1:8188'
let uuidCount = 0
const randomUUID = () => `b34d9635-2af1-4e44-8d0e-761ac9130${String(++uuidCount).padStart(3, '0')}`
const plain = value => JSON.parse(JSON.stringify(value))
const widget = value => ({
  ...value,
  setValue(next, { node, canvas } = {}) {
    assert.ok(node)
    assert.ok(canvas)
    this.value = next
  },
})

function createFixture({ mode = 'disabled' } = {}) {
  const clip = {
    id: 7,
    type: 'CLIPTextEncode',
    title: 'Positive prompt',
    widgets: [
      widget({ name: 'text', type: 'customtext', value: 'A clean product photo', element: { tagName: 'TEXTAREA' }, options: { min: 0 } }),
      widget({ name: 'password', type: 'text', value: 'never expose me' }),
    ],
  }
  const sampler = {
    id: 18,
    type: 'KSampler',
    title: 'Main sampler',
    widgets: [
      widget({ name: 'seed', type: 'number', value: 1234, options: { min: 0, max: 0xffffffff, step2: 1 } }),
      widget({ name: 'steps', type: 'number', value: 20, options: { min: 1, max: 100, step2: 1 } }),
      widget({ name: 'cfg', type: 'number', value: 7, options: { min: 0, max: 30, step2: 0.1 } }),
      widget({ name: 'denoise', type: 'number', value: 1, options: { min: 0, max: 1, step2: 0.01 } }),
    ],
  }
  const custom = {
    id: 23,
    type: 'my.custom.WorkflowNode',
    title: 'Private custom node',
    widgets: [widget({ name: 'password', type: 'text', value: 'never expose me' })],
  }
  const coreNode = {
    id: 29,
    type: 'CoreDetailNode',
    title: 'Generic built-in node',
    constructor: { nodeData: { isCoreNode: true } },
    widgets: [
      widget({ name: 'radius', type: 'number', value: 1.5, options: { min: 0, max: 10, step2: 0.5 } }),
      widget({ name: 'prompt', type: 'text', value: 'A useful detail' }),
      widget({ name: 'model_name', type: 'text', value: 'private.safetensors' }),
      widget({ name: 'sampler_name', type: 'combo', value: 'euler', options: { values: ['euler', 'dpmpp'] } }),
    ],
  }
  let changes = 0
  let dirties = 0
  const graph = {
    nodes: [clip, sampler, custom, coreNode],
    serialize() {
      return {
        nodes: this.nodes.map(node => ({
          id: node.id,
          type: node.type,
          title: node.title,
          widgets_values: node.widgets.map(widget => widget.value),
        })),
        extra: { ds: { selectedNode: 18 }, stable: true },
      }
    },
    setDirtyCanvas() { dirties++ },
  }
  for (const node of [clip, sampler, custom, coreNode]) {
    for (const item of node.widgets) item.node = node
  }
  const tracker = {
    changeCount: 0,
    activeState: null,
    captureCanvasState() { this.activeState = structuredClone(graph.serialize()) },
    beforeChange() { this.changeCount++ },
    afterChange() {
      this.changeCount--
      if (this.changeCount === 0) {
        changes++
        this.captureCanvasState()
      }
    },
  }
  const workflow = { filename: 'Unsaved Workflow', path: 'private/folder/Unsaved Workflow.json', graph, changeTracker: tracker }
  const app = {
    rootGraph: graph,
    canvas: { graph },
    extensionManager: { workflow: { activeWorkflow: workflow }, queueSettings: { mode } },
  }
  const context = vmContext(origin, app)
  return { app, context, graph, tracker, workflow, clip, sampler, custom, coreNode, changes: () => changes, dirties: () => dirties }
}

function vmContext(pageOrigin, app) {
  return {
    location: { origin: pageOrigin },
    window: { comfyAPI: { app: { app } } },
    crypto: { randomUUID, subtle: globalThis.crypto.subtle },
    TextEncoder,
    console,
  }
}

async function invoke(context, operation, payload) {
  const args = JSON.stringify([origin, operation, payload])
  return runInNewContext('(' + comfyCanvas.toString() + ')(...JSON.parse(' + JSON.stringify(args) + '))', context)
}

test('a background tab overview reads its unsaved title without serializing graph data or widgets', async () => {
  const { workflow, graph, context } = createFixture()
  Object.assign(workflow, { filename: '单张换装-迭代18次.json', isModified: true, isTemporary: true })
  graph.serialize = () => assert.fail('An overview never needs the full graph.')
  assert.deepEqual(plain(await invoke(context, 'overview')), {
    name: '单张换装-迭代18次', modified: true, temporary: true, path: null, nodeCount: 4,
  })
  workflow.isTemporary = false
  workflow.path = 'workflows/example.json'
  assert.equal((await invoke(context, 'overview')).path, workflow.path)
})

test('reads the active unsaved graph with a stable tab and revision while withholding paths and unsupported widget values', async () => {
  const fixture = createFixture()
  const first = await invoke(fixture.context, 'read')
  const second = await invoke(fixture.context, 'read')
  assert.equal(first.name, 'Unsaved Workflow')
  assert.match(first.tabId, /^[a-f\d-]{36}$/u)
  assert.match(first.revision, /^[a-f0-9]{64}$/u)
  assert.deepEqual(first, second)
  assert.equal(JSON.stringify(first).includes('private/folder'), false)
  assert.equal(JSON.stringify(first).includes('never expose me'), false)
  assert.deepEqual(plain(first.nodes.map(node => node.id)), ['7', '18', '23', '29'])
  assert.deepEqual(plain(first.nodes[0].widgets.map(widget => widget.name)), ['text'])
  assert.deepEqual(plain(first.nodes[1].widgets.map(widget => widget.name)), ['seed', 'steps', 'cfg', 'denoise'])
  assert.equal(first.nodes[1].widgets.find(widget => widget.name === 'steps').integer, true)
  assert.equal(first.nodes[1].widgets.find(widget => widget.name === 'cfg').integer, undefined)
  assert.deepEqual(plain(first.nodes[2].widgets), [])
  assert.deepEqual(plain(first.nodes[3].widgets.map(item => item.name)), ['radius', 'prompt'])
  assert.equal(fixture.changes(), 0)
})

test('APIMAX editable controls follow the current node options and skip linked inputs, files and service settings', async () => {
  const fixture = createFixture()
  const node = fixture.custom
  node.type = 'APIMAXAnatomySourceEdit'
  const definition = { isCoreNode: false, python_module: 'custom_nodes.comfyui_apimax_ecommerce' }
  node.constructor = { nodeData: definition }
  node.inputs = [{ name: 'prompt', link: 13 }]
  const resolution = widget({ name: 'resolution', label: '清晰度', type: 'combo', value: '2K', options: { values: ['1K', '2K', '4K'] } })
  const details = widget({ name: 'garment_details', type: 'customtext', element: { tagName: 'TEXTAREA' }, value: '' })
  node.widgets.push(resolution, details,
    widget({ name: 'variation', type: 'number', value: 1, options: { min: 0, max: 500, step2: 1 } }),
    widget({ name: 'repair_policy', type: 'combo', value: '快速打样', options: { values: ['快速打样', '完整精修'] } }),
    widget({ name: 'composition_policy', type: 'combo', value: 'current', options: { values: ['current', '/tmp/private'] } }),
    widget({ name: 'prompt', type: 'text', value: 'taken from upstream' }),
    widget({ name: 'filename_prefix', type: 'text', value: 'Private' }),
    widget({ name: 'context', type: 'text', value: 'Private' }))
  for (const item of node.widgets) item.node = node
  const read = () => invoke(fixture.context, 'read')
  const fields = snapshot => plain(snapshot.nodes.find(n => n.id === '23').widgets)
  const snapshot = await read()
  assert.deepEqual(fields(snapshot).map(w => w.name), ['resolution', 'garment_details', 'variation', 'repair_policy'])
  assert.deepEqual(fields(snapshot)[0], { name: 'resolution', label: '清晰度', value: '2K', type: 'string', choices: ['1K', '2K', '4K'] })
  assert.equal(fields(snapshot)[2].integer, true)
  const apply = value => invoke(fixture.context, 'apply', { revision: snapshot.revision, changes: [
    { nodeId: '23', widget: 'garment_details', value: '保留原款领口' }, { nodeId: '23', widget: 'resolution', value },
  ] })
  assert.equal((await apply('8K')).error, 'invalid')
  assert.equal(details.value, '')
  resolution.options.values.pop()
  assert.equal((await apply('4K')).error, 'stale')
  resolution.options.values.push('4K')
  assert.equal((await apply('4K')).applied, 2)
  assert.equal(resolution.value, '4K')
  assert.equal(details.value, '保留原款领口')
  assert.equal(fixture.changes(), 1)
  definition.api_node = true
  assert.deepEqual(fields(await read()), [])
  definition.api_node = false
  definition.python_module = 'custom_nodes.other'
  assert.deepEqual(fields(await read()), [])
})

test('applies one bounded batch as a single native tracked change and rejects further edits from the old revision', async () => {
  const fixture = createFixture()
  const { revision } = await invoke(fixture.context, 'read')
  const result = await invoke(fixture.context, 'apply', {
    revision,
    changes: [
      { nodeId: '18', widget: 'steps', value: 30 },
      { nodeId: '7', widget: 'text', value: 'White background, soft studio light' },
      { nodeId: '29', widget: 'radius', value: 2.5 },
    ],
  })
  assert.deepEqual(plain(result), { applied: 3 })
  assert.equal(fixture.sampler.widgets[1].value, 30)
  assert.equal(fixture.clip.widgets[0].value, 'White background, soft studio light')
  assert.equal(fixture.coreNode.widgets[0].value, 2.5)
  assert.equal(fixture.changes(), 1)
  assert.equal(fixture.dirties(), 1)
  assert.deepEqual(plain(await invoke(fixture.context, 'apply', {
    revision,
    changes: [{ nodeId: '18', widget: 'steps', value: 24 }],
  })), { error: 'stale' })
  assert.equal(fixture.sampler.widgets[1].value, 30)
  assert.equal(fixture.changes(), 1)
})

test('rejects stale targets, invalid ranges, duplicate edits, paths and secret-like prompt changes before mutating', async () => {
  const fixture = createFixture()
  const initial = await invoke(fixture.context, 'read')
  fixture.sampler.widgets[1].value = 24
  assert.deepEqual(plain(await invoke(fixture.context, 'apply', {
    revision: initial.revision,
    changes: [{ nodeId: '18', widget: 'steps', value: 30 }],
  })), { error: 'stale' })
  const current = await invoke(fixture.context, 'read')
  for (const changes of [
    [{ nodeId: '18', widget: 'steps', value: 101 }],
    [{ nodeId: '18', widget: 'steps', value: 2.5 }],
    [{ nodeId: '18', widget: 'steps', value: 30 }, { nodeId: '18', widget: 'steps', value: 40 }],
    [{ nodeId: '7', widget: 'text', value: 'Use /Users/private/token.txt' }],
    [{ nodeId: '23', widget: 'password', value: 'new-secret' }],
    Array.from({ length: 13 }, () => ({ nodeId: '18', widget: 'steps', value: 30 })),
  ]) {
    assert.deepEqual(plain(await invoke(fixture.context, 'apply', { revision: current.revision, changes })), { error: 'invalid' })
  }
  assert.equal(fixture.sampler.widgets[1].value, 24)
  assert.equal(fixture.changes(), 0)
})

test('does not apply when the active tab, editor origin or automatic queue mode changes', async () => {
  const fixture = createFixture()
  const snapshot = await invoke(fixture.context, 'read')
  const other = { ...fixture.workflow, graph: fixture.graph, changeTracker: fixture.tracker }
  fixture.app.extensionManager.workflow.activeWorkflow = other
  assert.deepEqual(plain(await invoke(fixture.context, 'apply', {
    revision: snapshot.revision,
    changes: [{ nodeId: '18', widget: 'steps', value: 30 }],
  })), { error: 'stale' })
  fixture.app.extensionManager.workflow.activeWorkflow = fixture.workflow
  fixture.app.extensionManager.queueSettings.mode = 'change'
  assert.deepEqual(plain(await invoke(fixture.context, 'apply', {
    revision: snapshot.revision,
    changes: [{ nodeId: '18', widget: 'steps', value: 30 }],
  })), { error: 'autoQueue' })
  assert.deepEqual(plain(await runInNewContext('(' + comfyCanvas.toString() + ')("http://127.0.0.1:9999", "read")', fixture.context)), { error: 'unavailable' })
  assert.equal(fixture.sampler.widgets[1].value, 20)
  assert.equal(fixture.changes(), 0)
})

test('restores the entire proposal when a native widget setter fails partway through', async () => {
  const fixture = createFixture()
  const radius = fixture.coreNode.widgets[0]
  const setValue = radius.setValue
  radius.setValue = function (value, options) {
    setValue.call(this, value, options)
    if (value === 4.5) throw new Error('The native widget rejected the proposed value.')
  }
  const { revision } = await invoke(fixture.context, 'read')
  assert.deepEqual(plain(await invoke(fixture.context, 'apply', {
    revision,
    changes: [
      { nodeId: '18', widget: 'steps', value: 30 },
      { nodeId: '29', widget: 'radius', value: 4.5 },
    ],
  })), { error: 'unsupported' })
  assert.equal(fixture.sampler.widgets[1].value, 20)
  assert.equal(radius.value, 1.5)
  assert.equal(fixture.tracker.activeState.nodes[1].widgets_values[1], 20)
  assert.equal(fixture.tracker.activeState.nodes[3].widgets_values[0], 1.5)
})

test('adapter source remains self-contained when serialized into the ComfyUI page', async () => {
  const source = await readFile(new URL('../src/comfyui-canvas.mjs', import.meta.url), 'utf8')
  assert.match(source, /export async function comfyCanvas/)
  assert.doesNotMatch(source, /from ['"]|import\s*\(/u)
})
