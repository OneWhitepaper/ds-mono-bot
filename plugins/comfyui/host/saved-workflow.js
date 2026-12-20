import { cleanText, PRIVATE_FIELD } from './canvas-chat.js'
import { checkGraph, isRecord } from './workflows.js'

const MAX_NODES = 72
const MAX_LINKS = 140
const MAX_INPUTS = 32
const MAX_TOTAL_INPUTS = 96
const MAX_SUMMARY_BYTES = 32 * 1024
const ID = /^[a-zA-Z0-9_-]{1,64}$/u
const LABEL = /^[\p{L}\p{N}_ .():,+-]{1,96}$/u
const validSlot = value => Number.isSafeInteger(value) && value >= 0

function idOf(session, value) {
  const id = Number.isSafeInteger(value) ? String(value) : value
  return typeof id === 'string' && ID.test(id) ? cleanText(session, id, 64) : undefined
}

function labelOf(session, value) {
  return typeof value === 'string' && LABEL.test(value) ? cleanText(session, value, 96) : undefined
}

function inputName(session, value) {
  const label = labelOf(session, value)
  return label && !PRIVATE_FIELD.test(label) ? label : undefined
}

function canvasLinks(session, raw) {
  if (!Array.isArray(raw)) return []
  return raw.flatMap(link => {
    const [, origin, fromSlot, target, toSlot] = Array.isArray(link)
      ? link : [null, link?.origin_id, link?.origin_slot, link?.target_id, link?.target_slot]
    const from = idOf(session, origin)
    const to = idOf(session, target)
    return from && to && validSlot(fromSlot) && validSlot(toSlot) ? [{ from, fromSlot, to, toSlot }] : []
  })
}

function limitSize(nodes, links) {
  // Keep the graph topology first, then use the remaining output for input descriptors.
  let remaining = MAX_SUMMARY_BYTES - 512
  const fits = value => {
    const size = Buffer.byteLength(JSON.stringify(value)) + 1
    if (size > remaining) return false
    remaining -= size
    return true
  }
  const limitedNodes = []
  const limitedIds = new Set()
  for (const node of nodes) {
    const row = { ...node, inputs: [] }
    if (!fits(row)) break
    limitedIds.add(row.id)
    limitedNodes.push(row)
  }
  const limitedLinks = links.filter(link => limitedIds.has(link.from) && limitedIds.has(link.to) && fits(link))
  let truncated = limitedNodes.length < nodes.length || limitedLinks.length < links.length
  for (const [index, row] of limitedNodes.entries()) {
    const inputs = nodes[index].inputs
    row.inputs = inputs.filter(fits)
    truncated ||= row.inputs.length < inputs.length
  }
  return { nodes: limitedNodes, links: limitedLinks, truncated }
}

export function savedWorkflowStructure(session, graph) {
  checkGraph(graph)
  const canvas = Array.isArray(graph.nodes)
  const entries = canvas ? graph.nodes.map(node => [node?.id, node])
    : Object.entries(graph).filter(([, node]) => typeof node?.class_type === 'string' && isRecord(node.inputs))
  const nodes = []
  const ids = new Set()
  const links = canvas ? canvasLinks(session, graph.links) : []
  let inputsOmitted = false
  let remainingInputs = MAX_TOTAL_INPUTS
  for (const [rawId, node] of entries.slice(0, MAX_NODES)) {
    const id = idOf(session, rawId)
    const type = labelOf(session, canvas ? node?.type : node.class_type)
    if (!id || !type || ids.has(id)) continue
    ids.add(id)
    const inputs = []
    if (canvas) {
      const sockets = Array.isArray(node.inputs) ? node.inputs : []
      const limit = Math.min(MAX_INPUTS, remainingInputs)
      inputsOmitted ||= sockets.length > limit
      for (const [slot, input] of sockets.slice(0, limit).entries()) {
        const name = inputName(session, input?.name)
        if (!name) continue
        const declaredType = labelOf(session, input.type)
        const widget = inputName(session, input.widget?.name)
        inputs.push({ name, slot, ...(declaredType ? { type: declaredType } : {}), ...(widget ? { widget } : {}) })
      }
    } else {
      const fields = Object.entries(node.inputs)
      const limit = Math.min(MAX_INPUTS, remainingInputs)
      inputsOmitted ||= fields.length > limit
      for (const [key, value] of fields.slice(0, limit)) {
        const name = inputName(session, key)
        if (!name) continue
        if (Array.isArray(value) && value.length === 2 && validSlot(value[1])) {
          const from = idOf(session, value[0])
          if (from) links.push({ from, fromSlot: value[1], to: id, toInput: name })
        } else if (['boolean', 'number', 'string'].includes(typeof value)) {
          inputs.push({ name, type: typeof value })
        }
      }
    }
    remainingInputs -= inputs.length
    nodes.push({ id, type, inputs })
  }
  const visibleLinks = links.filter(link => ids.has(link.from) && ids.has(link.to)).slice(0, MAX_LINKS)
  const bounded = limitSize(nodes, visibleLinks)
  return {
    format: canvas ? 'canvas' : 'api', nodeCount: entries.length, ...(canvas ? { linkCount: links.length } : {}),
    subgraphCount: Array.isArray(graph.definitions?.subgraphs) ? graph.definitions.subgraphs.length : 0,
    ...bounded, truncated: bounded.truncated || nodes.length !== entries.length || visibleLinks.length !== links.length || inputsOmitted,
  }
}
