import { createHash } from 'node:crypto'
import { chineseInputLabel } from './input-labels.js'

export const MAX_GRAPH_BYTES = 4 * 1024 * 1024
export const MAX_ACTIVE_JOBS = 16
const NAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/
const TYPES = new Set(['string', 'number', 'integer', 'boolean', 'image'])
const ID_TYPES = ['projectIds', 'botIds', 'roomIds']
const SECRET = /api[ _-]?key|token|secret|password|credential|authorization|cookie|access[ _-]?key/i
const BATCH_INPUT = /^(?:batch_size|num_images|image_count|num_outputs)$/i
const GENERATION_OPTIONS = new Map([
  ['resolution', 'Resolution'], ['quality', 'Quality'], ['aspect_ratio', 'Aspect ratio'],
  ['repair_policy', 'Repair policy'], ['face_scope', 'Face scope'], ['composition_policy', 'Composition policy'],
])

export const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
export const problem = (message, status = 400) => Object.assign(new Error(message), { status, code: 'comfyui/request' })
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function checkGraph(graph) {
  if (!isRecord(graph) || !Object.keys(graph).length || Buffer.byteLength(JSON.stringify(graph)) > MAX_GRAPH_BYTES) {
    throw problem('Choose a ComfyUI JSON workflow no larger than 4 MiB.')
  }
  const nodes = Object.values(graph)
  if (!Array.isArray(graph.nodes) && !nodes.some(node => isRecord(node) && typeof node.class_type === 'string' && isRecord(node.inputs))) {
    throw problem('This file is not a ComfyUI canvas or API workflow.')
  }
  return graph
}

export function generationChoices(input, options) {
  if (!GENERATION_OPTIONS.has(input) || !Array.isArray(options) || !options.length || options.length > 128
    || !options.every(item => typeof item === 'string' && item.length && item.length <= 160)) return null
  return [...new Set(options)]
}

export function graphFields(graph, catalog = {}) {
  if (Array.isArray(graph.nodes)) return []
  return Object.entries(graph).flatMap(([nodeId, node]) => {
    if (!isRecord(node?.inputs)) return []
    const schema = catalog[node.class_type]?.input
    return Object.entries(node.inputs).flatMap(([input, value]) => {
      if (Array.isArray(value) || isRecord(value) || SECRET.test(input) || input === 'source_mode') return []
      const spec = schema?.required?.[input] ?? schema?.optional?.[input]
      const limits = spec?.[1] ?? {}
      const upload = limits.image_upload === true && (limits.image_folder ?? 'input') === 'input' && !limits.multiselect
      const boardFile = node.class_type === 'APIMAXProductBoardInput' && ['board_image', 'main_image'].includes(input)
      const image = upload || boardFile || (node.class_type === 'LoadImage' && input === 'image')
      let choices
      if (!image && (Array.isArray(spec?.[0]) || spec?.[0] === 'COMBO')) {
        if (limits.multiselect) return []
        choices = generationChoices(input, Array.isArray(spec[0]) ? spec[0] : limits.options)
        if (!choices) return []
      }
      const type = image ? 'image' : spec?.[0] === 'INT' ? 'integer'
        : typeof value === 'number' || typeof value === 'boolean' ? typeof value
          : typeof value === 'string' && !/(path|file|directory|model|url|checkpoint|prefix)/i.test(input) ? 'string' : null
      if (!TYPES.has(type)) return []
      return [{ nodeId, input, nodeType: node.class_type, type,
        ...(type === 'image' && schema?.optional?.[input] ? { optional: true } : {}),
        ...(choices ? { choices } : {}),
        ...(type !== 'image' ? { default: value } : {}),
        ...(Number.isFinite(limits.min) ? { min: limits.min } : {}),
        ...(Number.isFinite(limits.max) ? { max: limits.max } : {}),
      }]
    })
  })
}

const IMAGE_ROLES = [
  [/clothing_mask|garment_mask|衣服遮罩|服装蒙版/i, 'garment_mask', 'Garment mask'],
  [/face_mask|脸部遮罩|面部蒙版/i, 'face_mask', 'Face mask'],
  [/repair_image|修复图层/i, 'repair_image', 'Repair image'],
  [/scene|background|场景|背景图|底图/i, 'scene_image', 'Scene image'],
  [/garment|product|clothing|商品|服装|衣服/i, 'product_image', 'Product image'],
  [/person|model_image|human|portrait|face|模特|人像|脸部/i, 'model_image', 'Model image'],
]

function imageRole(field, node, links, title) {
  const { input, nodeType } = field
  if (nodeType === 'APIMAXProductBoardInput') {
    const active = node.inputs.source_mode === '散图自动合成' ? 'main_image' : 'board_image'
    return input === active ? ['product_image', 'Product image'] : null
  }
  if (nodeType === 'APIMAXProductBoardUpload') {
    if (input === 'image') return ['product_image', 'Product image']
    if (node.inputs.source_mode === '直接使用组图') return null
    if (/^detail_[12]$/.test(input)) return ['product_' + input, 'Product detail ' + input.at(-1), true]
  }
  // Downstream sockets distinguish a garment, scene and face even when all three loaders have the same name.
  for (const hint of [input, links, title]) {
    const role = IMAGE_ROLES.find(([pattern]) => pattern.test(hint))
    if (role) return role.slice(1)
  }
  if (/mask|遮罩|蒙版/i.test(`${input} ${title}`) || /mask/i.test(links) && !/\bimage\b/i.test(links)) return ['mask_image', 'Mask image']
  if (/reference|ref_image|参考图/i.test(`${input} ${links} ${title}`)) return ['reference_image', 'Reference image']
  return ['image', title && !/^load[ _]?image$|^加载图像$/i.test(title) ? title : 'Image']
}

function inputRole(field, node, links) {
  const { input, type } = field
  const title = typeof node._meta?.title === 'string' ? node._meta.title.trim().slice(0, 80) : ''
  if (type === 'image') return imageRole(field, node, links, title)
  if (GENERATION_OPTIONS.has(input) && type !== 'boolean') return [input, GENERATION_OPTIONS.get(input)]
  if (type === 'string') {
    if (input === 'garment_details') return [input, 'Garment details']
    if (/^negative_prompt$/i.test(input)) return ['negative_prompt', 'Negative prompt']
    if (/^(?:prompt|positive_prompt|text_prompt)$/i.test(input)) return ['prompt', 'Prompt']
    if (input === 'text' && /^CLIPTextEncode/i.test(node.class_type)) {
      const direction = /positive|negative|正向|反向|负面/i.test(links) ? links : title
      return /negative|负面|反向/i.test(direction) ? ['negative_prompt', 'Negative prompt'] : ['prompt', 'Prompt']
    }
  }
  if (type === 'integer' || type === 'number') {
    if (input === 'variation') return [input, 'Variation ID']
    if (/^(?:seed|noise_seed)$/i.test(input)) return ['seed', 'Seed']
    if (input === 'width') return ['width', 'Width']
    if (input === 'height') return ['height', 'Height']
    if (BATCH_INPUT.test(input)) return ['batch_size', 'Image count']
  }
  return null
}

export function suggestBindings(graph, fields) {
  if (!fields.length) return []
  const consumers = new Map()
  for (const node of Object.values(graph)) {
    for (const [socket, link] of Object.entries(node?.inputs ?? {})) {
      if (!Array.isArray(link) || link.length !== 2 || !Number.isInteger(link[1])) continue
      const id = String(link[0])
      if (!consumers.has(id)) consumers.set(id, new Set())
      consumers.get(id).add(socket)
    }
  }
  const suggestions = []
  const counts = new Map()
  for (const field of fields) {
    const links = [...(consumers.get(field.nodeId) ?? [])].join(' ')
    const role = inputRole(field, graph[field.nodeId], links)
    if (!role || field.type !== 'image' && !validValue(field.type, field.default, field, false)) continue
    const [base, title, optional] = role
    const index = (counts.get(base) ?? 0) + 1
    counts.set(base, index)
    suggestions.push({ ...field, name: index === 1 ? base : `${base}_${index}`,
      label: index === 1 ? title : `${title} ${index}`, required: field.type === 'image' && !field.optional && !optional })
    if (suggestions.length === 48) break
  }
  return checkBindings(suggestions, fields)
}

export function clearReplacedPhotos(graph, values) {
  // A board can contain extra filenames saved by the editor outside its visible upload widgets.
  for (const { binding } of values) {
    if (binding.type !== 'image') continue
    const node = graph[binding.nodeId]
    if (node.class_type === 'APIMAXProductBoardUpload' && binding.input === 'image') {
      for (const input of ['detail_1', 'detail_2', 'extra_images']) {
        if (typeof node.inputs[input] === 'string') node.inputs[input] = input === 'extra_images' ? '[]' : ''
      }
    }
    if (node.class_type === 'APIMAXProductBoardInput' && binding.input === 'main_image' && typeof node.inputs.detail_images === 'string') {
      node.inputs.detail_images = '[]'
    }
  }
}

function validValue(type, value, binding, allowImage) {
  if (type === 'image') return allowImage && (typeof value === 'string' && value.length <= 4096 || isRecord(value))
  if (type === 'string') return typeof value === 'string' && value.length <= 32000 && (!binding.choices || binding.choices.includes(value))
  if (type === 'boolean') return typeof value === 'boolean'
  return (type === 'integer' ? Number.isSafeInteger(value) : Number.isFinite(value))
    && !(value < (binding.min ?? -Infinity) || value > (binding.max ?? Infinity))
}

export function checkBindings(input, fields, savedBindings = []) {
  if (!Array.isArray(input) || input.length > 48) throw problem('Use up to 48 parameters.')
  const names = new Set()
  const targets = new Set()
  return input.map(item => {
    if (!isRecord(item) || !NAME.test(item.name) || names.has(item.name) || ['constructor', 'prototype', '__proto__'].includes(item.name)) throw problem('Choose a unique parameter name using letters, numbers, underscores or hyphens.')
    const matchesInput = field => field.nodeId === String(item.nodeId) && field.input === item.input
    let field = fields.find(matchesInput)
    // Older imports exposed custom upload widgets as editable filenames.
    if (field?.type === 'image' && item.type === 'string' && savedBindings.some(saved => matchesInput(saved) && saved.type === 'string')) {
      field = { ...field, type: 'string' }
    }
    const target = JSON.stringify([String(item.nodeId), item.input])
    if (!field || field.type !== item.type || targets.has(target)) throw problem('Choose a supported input on a workflow node.')
    names.add(item.name)
    targets.add(target)
    const label = typeof item.label === 'string' ? item.label.trim().slice(0, 100) : ''
    const binding = { ...field, name: item.name, ...(label ? { label } : {}), required: item.required === true }
    delete binding.default
    if (field.type !== 'image') {
      const defaultValue = Object.hasOwn(item, 'default') ? item.default : field.default
      if (defaultValue !== undefined) {
        if (!validValue(binding.type, defaultValue, binding, false)) throw problem(`Invalid default for ${binding.name}.`)
        binding.default = defaultValue
      }
    }
    return binding
  })
}

export function prepareInputs(workflow, input = {}) {
  if (!isRecord(input)) throw problem('Workflow parameters must be a JSON object.')
  for (const key of Object.keys(input)) if (!workflow.bindings.some(item => item.name === key)) throw problem(`Unknown workflow parameter: ${key.slice(0, 64)}.`)
  const values = []
  for (const binding of workflow.bindings) {
    const value = Object.hasOwn(input, binding.name) ? input[binding.name] : binding.default
    if (binding.required && (value === undefined || typeof value === 'string' && !value.trim())) {
      throw problem(`Provide ${binding.name} before running this workflow.`)
    }
    if (value === undefined) continue
    if (!validValue(binding.type, value, binding, true)) throw problem(`Invalid value for ${binding.name}.`)
    values.push({ binding, value })
  }
  return values
}

export function cleanAccess(value, subjects) {
  if (!isRecord(value)) throw problem('Choose who can use this workflow.')
  return Object.fromEntries(ID_TYPES.map((kind, index) => {
    const allowed = new Set(subjects[['projects', 'bots', 'rooms'][index]].map(item => item.id))
    const selected = value[kind] ?? []
    if (!Array.isArray(selected) || selected.length > 256 || selected.some(id => !allowed.has(id))) throw problem('An access selection is no longer available.')
    return [kind, [...new Set(selected)]]
  }))
}

export function canUse(workflow, source) {
  if (!workflow?.published || !source) return false
  const { access } = workflow
  if (source.roomId) return access.roomIds.includes(source.roomId) && access.botIds.includes(source.botId)
  if (source.botId) return access.botIds.includes(source.botId)
  return access.projectIds.includes(source.projectId)
}

export const instanceKind = workflow => workflow.instanceId === 'managed' ? 'managed' : 'external'

function countParameter(bindings) {
  const matches = bindings.filter(item => BATCH_INPUT.test(item.input) && ['integer', 'number'].includes(item.type))
  return matches.length === 1 ? matches[0].name : undefined
}

function variationControl({ apiGraph, bindings }) {
  if (!apiGraph) return undefined
  // Folder and manifest workflows can already process many items in a single submission.
  for (const node of Object.values(apiGraph)) {
    if (/folder|manifest|directory|batch/i.test(node?.class_type) || Object.keys(node?.inputs ?? {}).some(key => BATCH_INPUT.test(key))) return undefined
  }
  const matches = bindings.filter(binding => /^(?:variation|seed|noise_seed)$/i.test(binding.input)
    && ['integer', 'number'].includes(binding.type) && Number.isSafeInteger(binding.default))
  return matches.length === 1 ? matches[0] : undefined
}

export function publishingLimit(workflow, requested = 1) {
  if (!Number.isSafeInteger(requested) || requested < 1 || requested > MAX_ACTIVE_JOBS || (requested > 1 && !variationControl(workflow))) {
    throw problem('Choose an available limit for separate runs.')
  }
  return requested
}

const searchable = value => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

export function matchingWorkflows(workflows, query) {
  if (query !== undefined && typeof query !== 'string') throw problem('Search using a workflow ID, name or input label.')
  const search = query?.trim().slice(0, 200) ?? ''
  const exact = search && workflows.find(workflow => workflow.id === search.toLowerCase())
  const terms = exact ? [] : search.split(/\s+/u).map(searchable).filter(Boolean)
  return (exact ? [exact] : workflows).flatMap(workflow => {
    const { id, name, revision, bindings } = workflow
    const keywords = searchable([name, ...bindings.flatMap(item => [item.name, item.label, chineseInputLabel(item.label)])].join(' '))
    if (!terms.every(term => keywords.includes(term))) return []
    const parameters = bindings.map(({ name, label, type, required, default: fallback, min, max, choices }) => ({
      name, label, type, required, min, max,
      ...(choices ? { choices } : {}),
      ...(type === 'string' && !choices ? { hasDefault: fallback !== undefined && (!required || Boolean(fallback.trim())) } : { default: fallback }),
    }))
    const variation = variationControl(workflow)
    return [{ id, name, revision, instance: instanceKind(workflow), parameters, countParameter: countParameter(bindings),
      ...(variation ? { variationParameter: variation.name, maxRuns: workflow.maxRuns ?? 1 } : {}) }]
  })
}

export function requestedRuns(workflow, { params = {}, outputCount }) {
  if (!isRecord(params)) throw problem('Workflow parameters must be a JSON object.')
  if (outputCount === undefined) return [params]
  if (!Number.isSafeInteger(outputCount) || outputCount < 1) throw problem('Choose a positive whole number for the image count.')
  const name = countParameter(workflow.bindings)
  if (name) {
    if (Object.hasOwn(params, name) && params[name] !== outputCount) throw problem('Provide a single image count.')
    return [{ ...params, [name]: outputCount }]
  }
  if (outputCount === 1) return [params]
  const variation = variationControl(workflow)
  if (!variation) throw problem('This workflow has no unambiguous batch or variation parameter. Ask before making separate runs.')
  if (outputCount > (workflow.maxRuns ?? 1) || outputCount > MAX_ACTIVE_JOBS) throw problem('This exceeds the allowed number of separate runs. Review access in the ComfyUI plugin.')
  const start = Object.hasOwn(params, variation.name) ? params[variation.name] : variation.default
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(start + outputCount - 1)) throw problem('Choose a whole number for the first variation.')
  return Array.from({ length: outputCount }, (_, index) => ({ ...params, [variation.name]: start + index }))
}

export function workflowView(record) {
  const { graph, apiGraph, graphHash, ...workflow } = record
  const variation = variationControl(record)
  return variation ? { ...workflow, variationParameter: variation.name, runLimit: MAX_ACTIVE_JOBS } : workflow
}

export function checkLocalNodes(graph, catalog) {
  for (const node of Object.values(graph)) {
    if (!isRecord(node) || typeof node.class_type !== 'string') continue
    const meta = Object.hasOwn(catalog, node.class_type) ? catalog[node.class_type] : null
    if (!meta) throw problem(`Missing ComfyUI node: ${node.class_type}.`)
    if (meta.api_node || meta.category?.startsWith?.('api node')) throw problem(`This workflow requires an external API node: ${node.class_type}.`)
    for (const [name, value] of Object.entries(node.inputs ?? {})) {
      if (typeof value !== 'string') continue
      const spec = meta.input?.required?.[name] ?? meta.input?.optional?.[name]
      const options = spec?.[0] === 'COMBO' ? spec[1]?.options : spec?.[0]
      if (Array.isArray(options) && !options.includes(value) && /model|ckpt|vae|lora|unet|control_net|clip|upscale/i.test(name)) {
        throw problem(`Missing model or incompatible selection for ${node.class_type}.`)
      }
    }
  }
}
