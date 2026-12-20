import assert from 'node:assert/strict'
import { test } from 'node:test'
import { savedWorkflowStructure } from '../host/saved-workflow.js'

test('reads current canvas links and leaves nested graphs in their original scope', () => {
  const node = { id: 1, type: 'EmptyImage' }
  const output = savedWorkflowStructure({}, {
    nodes: [node, { id: 2, type: 'SaveImage' }],
    links: [{ id: 9, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0 }],
    definitions: { subgraphs: [{ nodes: [node], links: [] }] },
  })
  assert.equal(output.subgraphCount, 1)
  assert.equal(output.nodeCount, 2)
  assert.equal(output.linkCount, 1)
  assert.equal(output.truncated, false)
  assert.deepEqual(output.links, [{ from: '1', fromSlot: 0, to: '2', toSlot: 0 }])
})

test('reads API input types and node references without copying parameter values', () => {
  const output = savedWorkflowStructure({}, {
    image: { class_type: 'EmptyImage', inputs: { width: 512, height: 768 } },
    save: { class_type: 'SaveImage', inputs: {
      images: ['image', 0], filename_prefix: 'private folder', prompt: 'private text', access_token: 'private credential',
    } },
  })
  assert.equal(output.format, 'api')
  assert.deepEqual(output.links, [{ from: 'image', fromSlot: 0, to: 'save', toInput: 'images' }])
  assert.deepEqual(output.nodes[1].inputs, [{ name: 'prompt', type: 'string' }])
  assert.doesNotMatch(JSON.stringify(output), /private|token|512|768/u)
})

test('bounds the returned structure of a large saved file', () => {
  const graph = { nodes: Array.from({ length: 120 }, (_, id) => ({
    id, type: '节点'.repeat(45), inputs: Array.from({ length: 12 }, (_, index) => ({
      name: '参数'.repeat(45) + index, type: '类别'.repeat(45), widget: { name: '配置'.repeat(45) },
    })),
  })), links: Array.from({ length: 250 }, (_, id) => [id, 0, 0, 1, 0]) }
  const output = savedWorkflowStructure({}, graph)
  assert.equal(output.nodeCount, graph.nodes.length)
  assert.equal(output.linkCount, graph.links.length)
  assert.equal(output.truncated, true)
  assert.ok(output.nodes.length < graph.nodes.length)
  assert.ok(output.links.length < graph.links.length)
  assert.ok(Buffer.byteLength(JSON.stringify(output)) < 32 * 1024)
})
