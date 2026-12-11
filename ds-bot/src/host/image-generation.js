import { randomUUID } from 'node:crypto'
import { isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { foregroundSessionOwner, passiveInput, resolveWorkflowContext } from './workflows/context.js'
import { checkImageModel, decodeGeneratedImage, imageApiUrls, imageFailure, MAX_IMAGE_REFERENCE_BYTES, MAX_IMAGE_REFERENCES, MAX_TOTAL_IMAGE_REFERENCE_BYTES, rasterMime, readImageReferenceBytes, requestImage, validImageModel } from './image-provider.js'
import { currentImageRequest, directImageRequest, imageCallKey, imageReferenceMessage, imageRequestCalls, lastGeneratedImage, projectImageReferences } from './image-intent.js'
import { completedImageBatch } from './image-completion.js'
import { avatarGenerationPrompt, AVATAR_DIRECTION_MAX_CHARS } from '../shared/avatar-generation.js'
import { cloudImageModel, sameImageSelection } from '../shared/cloud-image-model.js'
import { IMAGE_EDIT_TOOL, IMAGE_GENERATION_META, IMAGE_GENERATION_TOOL } from '../shared/generated-image.js'
import { MAX_IMAGE_OUTPUTS } from './image-count.js'

export { imageRequestTurn } from './image-intent.js'

const STATE = 'momoImageGeneration'
const TEST_PROMPT = 'A single small yellow flower on a plain white background, simple illustration, no lettering.'
const EMPTY_CLOUD = { status: 'unsupported', models: [] }
const CLOUD_STATES = new Set(['signed-out', 'unsupported', 'unavailable', 'ready'])
const EXTENSIONS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }
const MAX_PROMPT_LENGTH = 4000
const PARALLEL_IMAGES = 'For independent images or variations, submit the image tool calls together in one model step. In a program, use Promise.allSettled on the calls instead of awaiting each image one by one. Wait for all started calls to settle; retain successful outputs and do not start replacements or retry after a failure.'
const editUnavailable = () => imageFailure('The default image model does not support image editing. Select a model with editing support in Image Generation settings.')
const cloudEditUnavailable = () => imageFailure('MoMo Cloud has not enabled image editing for this model. Ask the site administrator to enable a compatible editing route, then refresh image models.')
const unavailable = () => imageFailure('Image generation is available in an active MoMo Bot or Agent conversation.')
const planningFailure = () => imageFailure('Leave plan mode before generating an image.')
const missingImageModel = () => imageFailure('Choose a default image model in Settings → Models → Image Generation.')

function laterDispatchCalls(tail, call) {
  const starts = tail.filter(event => ['tool/call', 'tool/ptc-dispatch-start'].includes(event.type))
  const key = ({ data }) => imageCallKey(data.subCallId ?? data.callId, data.rootCallId ?? data.parentCallId ?? data.callId ?? data.subCallId)
  const index = starts.findLastIndex(event => key(event) === call)
  if (index < 0) return new Set()
  const own = starts[index]
  const root = data => data.rootCallId ?? data.parentCallId
  return new Set(starts.slice(index + 1).filter(event => event.type === own.type && (own.type === 'tool/call'
    ? Number.isSafeInteger(own.data.step) && own.data.step === event.data.step && own.data.turn === event.data.turn
    : typeof root(own.data) === 'string' && root(own.data) === root(event.data))).map(key))
}

function editTarget(request, args) {
  const referenceIndex = args?.reference_index
  if (!request.editTargets) {
    if (referenceIndex != null || args?.edit_index != null) throw imageFailure('This edit uses its original reference set. Omit the per-image selectors.')
    return undefined
  }
  if (!Number.isSafeInteger(referenceIndex) || referenceIndex < 1 || referenceIndex > request.images.length) {
    throw imageFailure('Select one of the current message’s image references by its attachment number.')
  }
  const fixedEdit = request.editTargets.findIndex(target => target.referenceIndex === referenceIndex) + 1
  const editIndex = args?.edit_index ?? fixedEdit
  const target = Number.isSafeInteger(editIndex) ? request.editTargets[editIndex - 1] : undefined
  if (!target || (target.referenceIndex !== undefined && target.referenceIndex !== referenceIndex) || (fixedEdit && fixedEdit !== editIndex)) {
    throw imageFailure('Select the image that matches this edit; do not guess if the reference is unclear.')
  }
  return { referenceIndex, editIndex, target }
}

function recordedEditTargets(tail, request, statuses) {
  const recorded = new Map()
  for (const { type, data } of tail) {
    if (!['tool/call', 'tool/ptc-dispatch-start'].includes(type) || data?.name !== IMAGE_EDIT_TOOL) continue
    const id = data.subCallId ?? data.callId
    const key = imageCallKey(id, data.rootCallId ?? data.parentCallId ?? id)
    if (statuses.get(key) !== 'complete') continue
    try {
      const args = typeof data.arguments === 'string' ? JSON.parse(data.arguments) : data.arguments
      recorded.set(key, editTarget(request, args))
    } catch { /* A recorded charge without a usable selector cannot authorize further edits. */ }
  }
  return recorded
}

function inPlanMode(ctx, agent) {
  try {
    const controller = ctx.get?.('agentPresets')?.serviceFor?.(agent, 'planMode')
      ?? agent?.ctx?.get?.('planMode') ?? ctx.get?.('planMode')
    const state = controller?.get(agent)
    return state?.active === true || state?.pending === true
  } catch { return true }
}

function readSelection(value) {
  if (!['cloud', 'custom'].includes(value?.source) || !validImageModel(value.model)
    || (value.catalogId !== undefined && (value.source !== 'cloud' || value.catalogId !== true))) {
    throw imageFailure('Choose an image provider and model.', 'bot/invalid')
  }
  return { source: value.source, model: value.model, ...(value.catalogId === true ? { catalogId: true } : {}) }
}

function cleanCloud(raw) {
  if (!CLOUD_STATES.has(raw?.status)) return { status: 'unavailable', models: [] }
  const models = new Map()
  if (raw.status === 'ready' && Array.isArray(raw.models)) {
    for (const model of raw.models.slice(0, 1500)) {
      if (validImageModel(model?.id)) models.set(model.id, {
        id: model.id, name: typeof model.name === 'string' ? model.name.slice(0, 120) : model.id,
        ...(raw.catalogVersion === 2 && validImageModel(model.model) ? { model: model.model } : {}),
        ...(raw.catalogVersion === 2 && typeof model.group === 'string' && model.group ? { group: model.group.slice(0, 120) } : {}),
        ...(raw.catalogVersion === 2 && model.legacy === true ? { legacy: true } : {}),
        ...(model.supportsEdits === true ? { supportsEdits: true } : {}),
      })
    }
  }
  return { status: raw.status, models: [...models.values()], ...(raw.catalogVersion === 2 ? { catalogVersion: 2,
    ...(models.has(raw.defaultModelId) ? { defaultModelId: raw.defaultModelId } : {}) } : {}) }
}

function cloudFailure(error) {
  switch (error?.details?.momoAccountCode) {
    case 'authorization-expired':
    case 'needs-sign-in': return imageFailure('Sign in to MoMo Cloud again to generate an image.')
    case 'image-edit-unavailable': return cloudEditUnavailable()
    case 'image-model-unavailable': return imageFailure('This MoMo Cloud image model is no longer available to your account.')
    case 'insufficient-balance': return imageFailure('Your MoMo Cloud balance is too low for this image.')
    case 'rate-limited': return imageFailure('MoMo Cloud image generation is rate limited.')
    case 'network-timeout': return imageFailure('MoMo Cloud image generation timed out. Check your usage before requesting it again.')
    default: return imageFailure('MoMo Cloud image generation failed. Check your model, account balance and usage.')
  }
}

export function createImageGeneration(rt, { fetch, enabled = true, isClaimedRequest } = {}) {
  const credentials = () => rt.ctx.get?.('credentials')
  const attachments = () => rt.ctx.get?.('attachments')
  const active = () => enabled && typeof attachments()?.saveImage === 'function'
  const prefs = () => rt.state[STATE] ?? { custom: null }
  const selectionOf = (defaultModelId = rt.momoCloudImageDefault?.()) => {
    const current = prefs()
    if (Object.hasOwn(current, 'selection')) return current.selection
    return defaultModelId ? { source: 'cloud', model: defaultModelId, catalogId: true } : null
  }
  const used = new WeakMap()
  const liveCalls = new WeakMap()
  const referencePreviews = new WeakMap()
  const projectedReferenceNotes = new WeakSet()
  let updates = Promise.resolve()
  let previewing = false

  const writable = () => {
    if (!active()) throw unavailable()
    const reason = rt.readOnly?.()
    if (reason !== undefined) throw imageFailure(reason, 'bot/read-only')
  }
  const cloudModels = async signal => {
    if (!enabled || typeof rt.momoImageRequest !== 'function') return EMPTY_CLOUD
    try {
      const catalog = cleanCloud(await rt.momoImageRequest('image-models', undefined, signal))
      if (catalog.catalogVersion !== 2 || !rt.momoImagePreferences) return catalog
      return { ...catalog, models: catalog.models.map(row => {
        const preferences = rt.momoImagePreferences(row.id)
        if (!preferences) return row
        return { ...row, name: preferences.displayName ?? row.name, ...(preferences.visible === false ? { pickerHidden: true } : {}) }
      }) }
    } catch { signal?.throwIfAborted(); return { status: 'unavailable', models: [] } }
  }
  const customView = async item => {
    if (!item) return null
    const { baseUrl, model, credentialRef, responseFormat, supportsEdits } = item
    let hasKey = false
    try { hasKey = (await credentials()?.describe(credentialRef))?.configured === true } catch { /* Storage may be temporarily unavailable. */ }
    return { baseUrl, model, hasKey, ...(supportsEdits === true ? { supportsEdits } : {}), ...(responseFormat === 'b64_json' ? { responseFormat } : {}) }
  }
  const status = async (signal, cloud = cloudModels(signal)) => {
    const { custom } = prefs()
    const [catalog, configuration] = await Promise.all([cloud, customView(custom)])
    const selection = selectionOf(catalog.status === 'ready' ? catalog.defaultModelId ?? null : undefined)
    return { enabled: active(), cloud: catalog, selection, custom: configuration }
  }
  const removeKey = async (store, ref) => {
    if (!ref) return
    try { await store?.unset(ref) } catch { /* The superseded reference is not used again. */ }
  }

  async function set(body, signal) {
    await rt.load()
    writable()
    signal?.throwIfAborted()
    const previous = rt.state[STATE]
    const old = prefs()
    const store = credentials()
    let custom = old.custom
    let newKey
    let nextRef
    if (Object.hasOwn(body, 'custom')) {
      if (body.custom === null) custom = null
      else {
        const { baseUrl, model, apiKey, responseFormat, supportsEdits } = body.custom ?? {}
        if (!validImageModel(model) || typeof baseUrl !== 'string' || baseUrl.length > 2048) throw imageFailure('Enter an image API URL and a valid model ID.', 'bot/invalid')
        if (apiKey !== undefined && (typeof apiKey !== 'string' || apiKey.length > 4096 || !/^[!-~]+$/.test(apiKey))) throw imageFailure('Enter a valid image API key.', 'bot/invalid')
        if (responseFormat !== undefined && responseFormat !== 'b64_json') throw imageFailure('Choose a supported image response format.', 'bot/invalid')
        if (supportsEdits !== undefined && typeof supportsEdits !== 'boolean') throw imageFailure('Choose whether the image API supports editing.', 'bot/invalid')
        const normalized = imageApiUrls(baseUrl).base
        const previousRef = old.custom?.credentialRef
        if (!apiKey && (!previousRef || new URL(old.custom.baseUrl).origin !== new URL(normalized).origin || !(await store?.describe(previousRef))?.configured)) {
          throw imageFailure('Enter the API key for this image API address.', 'bot/invalid')
        }
        if (apiKey) {
          if (!store?.set) throw imageFailure('Secure credential storage is unavailable.')
          nextRef = `MOMO_IMAGE_${randomUUID().replaceAll('-', '').toUpperCase()}`
          newKey = apiKey
        }
        custom = { baseUrl: normalized, model, credentialRef: nextRef ?? previousRef, ...(supportsEdits === true ? { supportsEdits } : {}), ...(responseFormat ? { responseFormat } : {}) }
      }
    }
    let selection = !Object.hasOwn(body, 'selection') ? old.selection : body.selection === null ? null : readSelection(body.selection)
    if (!Object.hasOwn(body, 'selection') && selection?.source === 'custom') selection = custom ? { source: 'custom', model: custom.model } : null
    if (selection?.source === 'custom' && selection.model !== custom?.model) throw imageFailure('Save the custom image model before making it the default.', 'bot/invalid')
    let catalog
    if (selection?.source === 'cloud' && !sameImageSelection(selection, old.selection)) {
      catalog = await cloudModels(signal)
      if ((catalog.catalogVersion === 2 && selection.catalogId !== true) || !cloudImageModel(catalog, selection)) {
        throw imageFailure('Choose an image model currently available to your MoMo Cloud account.')
      }
    }
    signal?.throwIfAborted()
    if (nextRef) {
      try { await store.set(nextRef, newKey) } catch { throw imageFailure('MoMo could not save the image API key in secure storage.') }
    }
    const next = { ...(selection !== undefined ? { selection } : {}), custom }
    rt.state[STATE] = next
    try { await rt.save({ required: true }) } catch (error) {
      if (rt.state[STATE] === next) {
        if (previous === undefined) delete rt.state[STATE]
        else rt.state[STATE] = previous
      }
      await removeKey(store, nextRef)
      throw error
    }
    if (old.custom?.credentialRef !== custom?.credentialRef) await removeKey(store, old.custom?.credentialRef)
    return status(signal, catalog)
  }

  async function customRoute(config) {
    const route = prefs().custom
    if (route?.model !== config.model) throw imageFailure('Set up the custom image model in Settings → Models → Image Generation.')
    let key
    try { key = (await credentials()?.resolve(route.credentialRef))?.value } catch { /* Route is unavailable while storage is locked. */ }
    if (!key) throw imageFailure('The custom image API key is unavailable. Check Image Generation settings.')
    return { baseUrl: route.baseUrl, model: route.model, key, responseFormat: route.responseFormat, supportsEdits: route.supportsEdits === true, fetch }
  }

  async function sourceImages(session, request, signal, target, keepPositions = false) {
    let refs = target ? [request.images[target.referenceIndex - 1]] : request.images
    if (refs.length === 0 && request.previous) {
      const last = await lastGeneratedImage(session, request.seq, signal)
      if (!last) throw imageFailure('There is no generated image to edit in this conversation. Add an image as a reference and send it with your edit instructions.')
      refs = [last]
    }
    if (refs.length === 0) throw imageFailure('Add an image as a reference and send it with your edit instructions.')
    if (refs.length > MAX_IMAGE_REFERENCES) throw imageFailure('Attach up to four reference images for one edit.')
    const images = []
    let total = 0
    for (const ref of keepPositions ? refs : new Map(refs.map(item => [item?.attachmentId, item])).values()) {
      signal?.throwIfAborted()
      if (!ref?.attachmentId || !Object.hasOwn(EXTENSIONS, ref.mediaType)) throw imageFailure('Use a PNG, JPEG or WebP reference image.')
      if (!(ref.bytes > 0 && ref.bytes <= MAX_IMAGE_REFERENCE_BYTES) || total + ref.bytes > MAX_TOTAL_IMAGE_REFERENCE_BYTES) throw imageFailure('The reference images are too large.')
      let bytes
      try {
        if (ref.verbatim === true) {
          bytes = await readImageReferenceBytes(attachments(), ref, signal)
        } else {
          const stored = await attachments().readImage(ref, signal)
          if (stored?.data instanceof Uint8Array) bytes = Buffer.from(stored.data)
        }
      } catch { signal?.throwIfAborted() }
      if (bytes?.byteLength !== ref.bytes) throw imageFailure('MoMo could not read a reference image. Add it to the conversation again.')
      if (rasterMime(bytes) !== ref.mediaType) throw imageFailure('Use a PNG, JPEG or WebP reference image.')
      total += ref.bytes
      images.push({ bytes, mediaType: ref.mediaType })
    }
    return images
  }

  async function generate(route, prompt, signal, resolvedCustom, images = []) {
    signal?.throwIfAborted()
    if (route.source === 'custom') return requestImage({ ...(resolvedCustom ?? await customRoute(route)), prompt, signal, ...(images.length ? { images } : {}) })
    if (typeof rt.momoImageRequest !== 'function') throw imageFailure('MoMo Cloud image generation is unavailable on this host.')
    const editing = images.length > 0
    const body = { model: route.model, prompt, ...(route.catalogId === true ? { catalogId: true } : {}),
      ...(editing ? { images: images.map(({ bytes, mediaType }) => ({ mediaType, data: bytes.toString('base64') })) } : {}) }
    let raw
    try { raw = await rt.momoImageRequest(editing ? 'image-edit' : 'image-generate', body, signal) }
    catch (error) { signal?.throwIfAborted(); throw cloudFailure(error) }
    return decodeGeneratedImage(raw?.data)
  }

  return {
    configured: () => active() && Boolean(selectionOf()),
    capabilityPrompt(agent, request) {
      if (!active()) return ''
      const selection = selectionOf()
      if (!selection) return 'MoMo supports image generation. To use it, choose a default image model in Settings → Models → Image Generation.'
      if (selection.source === 'cloud' && ['signed-out', 'unconfigured', 'expired'].includes(rt.momoAccountStatus?.state)) {
        return 'MoMo Cloud is the configured image provider. Sign in to MoMo Cloud to generate an image.'
      }
      if (inPlanMode(rt.ctx, agent)) return 'MoMo has a default image model configured. Leave plan mode before generating an image.'
      const capability = 'MoMo has a default image model configured separately from the chat model. It can generate up to 10 separate images in one message, using one image tool call per output; do not substitute a collage for separate images. Use the current image tool definitions and limits even if an earlier reply described a different limit. If asked whether MoMo can generate images, explain that it can and ask what to draw if the subject is missing. Use the image tool when available for an explicit request in this desktop conversation. A capability question alone does not authorize generation.'
      const separate = request?.editTargets ? ' These are edits of individual originals, so use one attachment number per call and preserve the pairing with each edit instruction. Ask for clarification if you cannot identify a target.' : ''
      return request ? `${capability} The current image request permits up to ${request.count} separate outputs through ${request.tool}. Complete the number of outputs the user requested, with a separate visual prompt for each.${separate} ${PARALLEL_IMAGES}` : capability
    },
    async eligible(agent, signal) {
      if (!active() || rt.readOnly?.() !== undefined || !agent?.session?.id) return false
      try {
        const context = await resolveWorkflowContext(rt, agent.session.id, { signal, modelAgent: agent })
        return context.agent === agent && context.executionKind === 'dsh'
      } catch { return false }
    },
    async prepareReferences(sessionId, blocks, requestId, signal, modelAgent) {
      const photos = blocks.filter(block => block.type === 'image')
      if (!photos.length || !active()) return blocks
      const content = blocks.map((block, index) => block.type === 'image' ? { ...block, attachment: { attachmentId: String(index) } } : block)
      if (directImageRequest({ source: { kind: 'user', rpcId: requestId }, content })?.tool !== IMAGE_EDIT_TOOL) return blocks
      let target
      try { target = await resolveWorkflowContext(rt, sessionId, { signal, write: true, modelAgent }) }
      catch { signal?.throwIfAborted(); return blocks }
      if (target.executionKind !== 'dsh') return blocks
      if (inPlanMode(rt.ctx, target.agent)) throw planningFailure()
      if (!this.configured()) throw missingImageModel()
      const uploads = rt.ctx.get?.('fileUploads')
      if (typeof uploads?.uploadStream !== 'function') throw imageFailure('File uploads are not available on this host')
      if (photos.length > MAX_IMAGE_REFERENCES) throw imageFailure('Attach up to four reference images for one edit.')
      let total = 0
      const validated = photos.map(({ data, mediaType }, index) => {
        if (typeof data !== 'string' || data.length > Math.ceil(MAX_IMAGE_REFERENCE_BYTES / 3) * 4) throw imageFailure('The reference images are too large.')
        const bytes = Buffer.from(data, 'base64')
        const mime = rasterMime(bytes)
        if (!mime || mime !== mediaType) throw imageFailure('Use a PNG, JPEG or WebP reference image.')
        total += bytes.length
        if (total > MAX_TOTAL_IMAGE_REFERENCE_BYTES) throw imageFailure('The reference images are too large.')
        return { bytes, name: `momo-image-reference-${index + 1}.${EXTENSIONS[mime]}` }
      })
      const receipts = []
      for (const { bytes, name } of validated) {
        signal?.throwIfAborted()
        const { receiptId } = await uploads.uploadStream({ sessionId, name, data: (async function* () { yield bytes })(), signal })
        receipts.push({ type: 'file', receiptId })
      }
      let index = 0
      return blocks.map(block => block.type === 'image' ? receipts[index++] : block)
    },
    async projectReferences(sessionId, messages, signal, vision) {
      if (!this.configured()) return messages
      const reference = imageReferenceMessage(messages)
      const { message, intent } = reference
      if (intent?.tool !== IMAGE_EDIT_TOOL || !intent.images.length || message.content.some(block => projectedReferenceNotes.has(block))) return messages
      const agent = rt.ctx.get?.('agents')?.get?.(sessionId)
      const provider = agent?.session?.requestHeader?.()?.config?.provider ?? agent?.model?.current?.()?.provider
      if (agent?.session?.id !== sessionId || rt.isLocalAgentSession?.(sessionId) || provider?.startsWith('local-') || ['side', 'subagent'].includes(agent.session.header?.origin)) return messages
      signal?.throwIfAborted()
      try { foregroundSessionOwner(rt, sessionId, { modelAgent: agent }) } catch { return messages }
      let previews
      let descriptions
      if (vision && intent.editTargets?.some(target => target.referenceIndex === undefined)) {
        const session = agent.session
        let entry = referencePreviews.get(session)
        if (!entry || entry.id !== message.id) entry = { id: message.id }
        if (message.id && isClaimedRequest?.(agent, message.id) && !inPlanMode(rt.ctx, agent)) {
          const direct = await vision.accepts()
          if (!entry.previews) {
            try {
              const inputs = await sourceImages(session, intent, signal, undefined, true)
              const saved = await attachments().saveImages(inputs.map(({ bytes, mediaType }) => ({ data: bytes, mediaType })))
              if (saved.length === intent.images.length) entry.previews = saved
            } catch { signal?.throwIfAborted() }
          }
          if (direct) previews = entry.previews
          else if (entry.previews) {
            if (!entry.descriptionRequest) entry.descriptionRequest = vision.describe(entry.previews).catch(() => undefined)
            descriptions = await entry.descriptionRequest
          }
        }
        referencePreviews.set(session, { ...entry, visible: Boolean(previews || descriptions) })
      }
      signal?.throwIfAborted()
      const projected = projectImageReferences(messages, { previews, descriptions }, reference)
      if (projected !== messages) {
        for (const block of projected[reference.index].content) if (!message.content.includes(block)) projectedReferenceNotes.add(block)
      }
      return projected
    },
    async endpoint(action, body = {}, signal) {
      await rt.load()
      if (action === 'status' || action === 'models') return status(signal)
      if (action === 'set') {
        const task = updates.then(() => set(body, signal))
        updates = task.catch(() => {})
        return task
      }
      if (action === 'test') {
        if (!active()) throw unavailable()
        const route = readSelection(body)
        if (route.source === 'custom') return checkImageModel({ ...await customRoute(route), signal })
        const catalog = await cloudModels(signal)
        const verifiedModel = Boolean(cloudImageModel(catalog, route))
        return verifiedModel ? { ok: true, verifiedModel } : { ok: false, verifiedModel: false, message: 'This image model is not available to your MoMo Cloud account.' }
      }
      if (action === 'preview' || action === 'avatar') {
        writable()
        const avatar = action === 'avatar'
        if (body.confirmed !== true) throw imageFailure(avatar
          ? 'Confirm that the avatar image may be billed by the selected provider.'
          : 'Confirm that the test image may be billed by the selected provider.')
        if (previewing) throw imageFailure('An image preview is already being generated.')
        const route = readSelection(body)
        let prompt = TEST_PROMPT
        if (avatar) {
          const selected = selectionOf()
          if (!sameImageSelection(selected, route)) throw imageFailure('The default image model changed. Reopen the avatar generator and try again.')
          const botId = typeof body.botId === 'string' ? body.botId : ''
          const bot = Object.hasOwn(rt.state.bots, botId) ? rt.state.bots[botId] : undefined
          if (!bot) throw imageFailure('Choose an existing Bot.', 'bot/not-found')
          if (typeof body.direction !== 'string' || body.direction.length > AVATAR_DIRECTION_MAX_CHARS) throw imageFailure('Describe the avatar in up to 400 characters.', 'bot/invalid')
          prompt = avatarGenerationPrompt(bot, body.direction)
        }
        previewing = true
        try {
          const generated = await generate(route, prompt, signal)
          const image = await attachments().saveImage({ data: generated.bytes, mediaType: generated.mime, name: `${avatar ? 'avatar-preview' : 'test-image'}.${EXTENSIONS[generated.mime]}` })
          signal?.throwIfAborted()
          const stored = await attachments().readImage(image, signal)
          return { mime: image.mediaType, data: Buffer.from(stored.data).toString('base64') }
        } catch (error) {
          signal?.throwIfAborted()
          if (error?.code === 'bot/refused') throw error
          throw imageFailure(avatar ? 'MoMo could not display the avatar preview. Check provider usage before trying again.'
            : 'MoMo could not display the test image. Check provider usage before trying again.')
        } finally { previewing = false }
      }
      throw imageFailure('Unknown image generation setting.', 'bot/invalid')
    },
    async run(args, exec, tool = IMAGE_GENERATION_TOOL) {
      const { agent, signal } = exec
      if (!agent?.session) throw unavailable()
      if (typeof exec.callId !== 'string' || !exec.callId) throw imageFailure('The image tool call has no execution identity.')
      const call = imageCallKey(exec.callId, exec.rootCallId ?? exec.callId)
      let live = liveCalls.get(agent)
      if (!live) liveCalls.set(agent, live = new Map())
      if (live.has(call)) throw imageFailure('This image tool call was already attempted. Do not replay it.')
      const entry = { session: agent.session, requestSeq: undefined }
      live.set(call, entry)
      try {
        if (!await this.eligible(agent, signal)) throw unavailable()
        if (inPlanMode(rt.ctx, agent)) throw planningFailure()
        const session = agent.session
        const owner = foregroundSessionOwner(rt, session.id, { modelAgent: agent })
        const observed = session.seq
        const request = await currentImageRequest(session)
        signal?.throwIfAborted()
        entry.requestSeq = request?.seq
        const needsRequest = () => imageFailure('Use this tool only when the current user message explicitly asks for an image.')
        if (request?.tool !== tool) throw needsRequest()
        const savedRoute = rt.state[STATE]
        const route = selectionOf()
        if (!route) throw missingImageModel()
        const selected = tool === IMAGE_EDIT_TOOL ? editTarget(request, args) : undefined
        if (selected && request.editTargets.some(target => target.referenceIndex === undefined)) {
          const shown = referencePreviews.get(session)
          if (!request.messageId || shown?.id !== request.messageId || !shown.visible) {
            throw imageFailure('This chat model cannot identify the attached images. Resend the images with edits labeled by attachment number.')
          }
        }
        const prompt = selected?.target.prompt ?? (typeof args?.prompt === 'string' ? args.prompt.trim() : '')
        if (!prompt || prompt.length > MAX_PROMPT_LENGTH) throw imageFailure('Provide an image prompt of up to 4000 characters.', 'bot/invalid')
        const custom = route.source === 'custom' ? await customRoute(route) : undefined
        let images
        if (tool === IMAGE_EDIT_TOOL) {
          if (custom) {
            if (!custom.supportsEdits) throw editUnavailable()
          } else {
            const catalog = await cloudModels(signal)
            if (catalog.status === 'signed-out') throw imageFailure('Sign in to MoMo Cloud again to generate an image.')
            if (catalog.status === 'unavailable') throw imageFailure('MoMo could not check this cloud model’s image editing support. Try again when the connection is available.')
            const cloud = cloudImageModel(catalog, route)
            if (!cloud) throw imageFailure('This MoMo Cloud image model is no longer available to your account.')
            if (!cloud.supportsEdits) throw cloudEditUnavailable()
          }
          images = await sourceImages(session, request, signal, selected)
        }
        let latestSeq = observed
        let latest = request
        while (session.seq !== latestSeq) {
          latestSeq = session.seq
          latest = await currentImageRequest(session)
          signal?.throwIfAborted()
          if (latest?.seq !== request.seq) throw needsRequest()
        }
        signal?.throwIfAborted()
        writable()
        try {
          const current = foregroundSessionOwner(rt, session.id, { modelAgent: agent })
          if (current.ownerKey !== owner.ownerKey || current.logicalAddress !== owner.logicalAddress || current.private !== owner.private
            || agent.session !== session || rt.ctx.get?.('agents')?.get?.(session.id) !== agent || rt.isLocalAgentSession?.(session.id)) throw unavailable()
        } catch { throw unavailable() }
        if (inPlanMode(rt.ctx, agent)) throw planningFailure()
        const currentRoute = selectionOf()
        if (rt.state[STATE] !== savedRoute || !sameImageSelection(currentRoute, route)) {
          throw imageFailure('The default image model changed. Ask for the image in a new message.')
        }
        let attempts = used.get(agent)
        if (attempts?.seq !== request.seq) {
          attempts = { seq: request.seq, calls: new Map(), edits: new Map() }
          used.set(agent, attempts)
        }
        // Rebuild the budget after a host restart without replaying a possibly billed call.
        const pending = laterDispatchCalls(latest.tail, call)
        const statuses = imageRequestCalls(latest.tail)
        for (const [key, status] of statuses) {
          if (status === 'running' && !attempts.calls.has(key)) {
            const sibling = live.get(key)
            // Harness logs later siblings before their approval/preflight finishes.
            if (key === call || pending.has(key) || sibling?.session === session && (sibling.requestSeq === undefined || sibling.requestSeq === request.seq)) continue
          }
          if (status !== 'running' || !attempts.calls.has(key)) attempts.calls.set(key, status === 'running' ? 'unknown' : status)
        }
        if (attempts.calls.has(call)) throw imageFailure('This image tool call was already attempted. Do not replay it.')
        if ([...attempts.calls.values()].some(status => status === 'failed' || status === 'unknown')) {
          throw imageFailure('An image request failed or was interrupted. Keep the completed images and check usage before asking for the remaining images in a new message.')
        }
        if (selected) {
          const recorded = recordedEditTargets(latest.tail, request, statuses)
          for (const [key, status] of attempts.calls) {
            const prior = attempts.edits.get(key) ?? recorded.get(key)
            if (status === 'complete' && !prior) throw imageFailure('An earlier edit’s attachment is unknown. Keep the completed images and ask for the remaining edits in a new message.')
            if (prior && (prior.referenceIndex === selected.referenceIndex || prior.editIndex === selected.editIndex)) {
              throw imageFailure('This attachment or edit was already attempted. Use a different requested attachment and edit.')
            }
          }
        }
        if (attempts.calls.size >= request.count) throw imageFailure(request.count >= MAX_IMAGE_OUTPUTS
          ? 'Generate at most 10 images per message. Ask for the remaining images in a new message.'
          : 'The requested number of images has been reached. Ask for additional images in a new message.')
        attempts.calls.set(call, 'running')
        if (selected) attempts.edits.set(call, selected)
        try {
          const result = await generate(route, prompt, signal, custom, images)
          signal?.throwIfAborted()
          let image
          try { image = await attachments().saveImage({ data: result.bytes, mediaType: result.mime }) }
          catch { throw imageFailure('The provider responded, but MoMo could not store the image. Check your usage before trying again.') }
          signal?.throwIfAborted()
          attempts.calls.set(call, 'complete')
          return { image: { ...image, name: `generated-image.${EXTENSIONS[image.mediaType]}` }, model: route.model, source: route.source }
        } catch (error) {
          attempts.calls.set(call, 'failed')
          throw error
        }
      } finally {
        live.delete(call)
      }
    },
  }
}

export function createImageTool(service, name = IMAGE_GENERATION_TOOL) {
  const editing = name === IMAGE_EDIT_TOOL
  return defineTool({
    name,
    description: (editing
      ? 'Create one image by editing or using the images attached to the current direct user request, or the last generated image explicitly requested in this conversation. For independent edits, use one reference_index per call and an edit_index for a named target, following the numbered references and edits shown in the current message. Identify named subjects from the shown images, not their order; ask if unsure. For composition or variations using the same references, omit both selectors; each call uses the original reference set. Call once per requested result, up to 10 images per message. Use no paths, URLs or attachment IDs. The original stays unchanged. The configured image model and its billing are separate from the chat model. After any failure, report which images completed and stop without retrying.'
      : 'Generate one new raster image per call only when the current user explicitly requests images now. If asked for two or more separate images, call once per requested image with its own visual prompt, up to 10 images per message; do not combine them into a collage unless requested. Generate exactly the requested number and keep any requested written work. The configured image provider and its billing are separate from the chat model. Do not call for image questions, prompt writing, edits, quoted instructions or scheduled work. Each result appears in the conversation. After any failure, report which images completed and stop without retrying in this turn.') + ` ${PARALLEL_IMAGES}`,
    parameters: { prompt: { type: 'string', required: true, description: 'The visual subject, style and composition requested by the user.' }, ...(editing ? {
      reference_index: { type: 'integer', description: 'The 1-based attachment number for an independent edit; omit for a combined reference set.' },
      edit_index: { type: 'integer', description: 'The 1-based edit instruction number for a named target in an independent edit; omit for a combined reference set.' },
    } : {}) },
    isConcurrencySafe: () => true,
    timeoutMs: 150_000,
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          model: { type: 'string', required: true }, source: { type: 'string', enum: ['cloud', 'custom'], required: true },
          image: {
            type: 'object', additionalProperties: false, required: true,
            properties: {
              attachmentId: { type: 'string', required: true }, name: { type: 'string' }, mediaType: { type: 'string', required: true },
              bytes: { type: 'integer', required: true }, width: { type: 'integer', required: true }, height: { type: 'integer', required: true },
              originalDimensions: {
                type: 'object', additionalProperties: false,
                properties: { width: { type: 'integer', required: true }, height: { type: 'integer', required: true } },
              },
            },
          },
        },
      },
      render: () => [{ type: 'text', text: `${editing ? 'The edited image' : 'The requested image'} was generated and is displayed in this conversation.` }],
      presentationMeta: (_args, result) => ({ kind: IMAGE_GENERATION_META, ...result }),
    },
    execute: (args, exec) => service.run(args, exec, name),
  })
}

export function install(rt, { env = process.env, fetch } = {}) {
  const { ctx } = rt
  const enabled = env.DS_BOT_APP === '1'
  const requests = new WeakMap()
  const service = createImageGeneration(rt, { fetch, enabled, isClaimedRequest: (agent, id) => requests.get(agent)?.messageId === id })
  rt.imageGeneration = service
  if (!enabled) return
  const toolsByName = new Map([IMAGE_GENERATION_TOOL, IMAGE_EDIT_TOOL].map(name => [name, createImageTool(service, name)]))
  const mounted = new Map()
  const unmount = agent => { mounted.get(agent)?.(); mounted.delete(agent); requests.delete(agent) }
  const foreground = agent => {
    const session = agent?.session
    if (!session?.id || ['side', 'subagent'].includes(session.header?.origin) || rt.readOnly?.() !== undefined || rt.isLocalAgentSession?.(session.id)) return undefined
    const provider = session.requestHeader?.()?.config?.provider ?? agent.model?.current?.()?.provider
    if (provider?.startsWith('local-')) return undefined
    try { return foregroundSessionOwner(rt, session.id, { modelAgent: agent }) } catch { return undefined }
  }
  const offPrompt = ctx.systemPrompt?.section({
    name: 'momo-image-capability', order: 10320, interpolate: false,
    text: context => foreground(context?.agent) ? service.capabilityPrompt(context.agent, requests.get(context.agent)) : '',
  })
  // Inbox claims run before Harness captures the step's tool registry and prompt.
  const offClaim = ctx.on('agent/inbox/claimed', ({ agent, message }) => {
    if (passiveInput(message)) return
    unmount(agent)
    if (!service.configured() || inPlanMode(ctx, agent)) return
    const request = directImageRequest(message)
    const tool = toolsByName.get(request?.tool)
    const owner = tool && foreground(agent)
    if (!owner) return
    const tools = agent.ctx?.get?.('tools')
    if (tools?.register) {
      mounted.set(agent, tools.register(tool))
      requests.set(agent, { ...request, messageId: message.id, owner })
    }
  })
  const offEnd = ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end') return
    const agent = ctx.get?.('agents')?.get?.(session.id)
    if (agent?.session === session) unmount(agent)
  })
  const offDisposed = ctx.on('agent/disposed', ({ agent }) => unmount(agent))
  // Inspect the exact loop request before presentation middleware can rewrite it.
  const offComplete = ctx.on('llm/stream', (options, next) => {
    if (!options.sessionId || options.purpose !== undefined || !isAgentLoopRequest(options) || options.signal?.aborted) return next()
    const agents = ctx.get?.('agents')
    const agent = agents?.get?.(options.sessionId)
    const claim = requests.get(agent)
    if (!claim?.imagesOnly || !claim.messageId || agents.currentInitiator?.() !== agent) return next()
    const { session } = agent
    const latest = options.messages.findLast(message => message.role === 'user' && !passiveInput(message))
    if (latest?.id !== claim.messageId) return next()
    const canComplete = () => {
      const owner = foreground(agent)
      return owner?.ownerKey === claim.owner.ownerKey && owner.logicalAddress === claim.owner.logicalAddress && owner.private === claim.owner.private
        && agent.session === session && agents.get(session.id) === agent && requests.get(agent) === claim
        && !inPlanMode(ctx, agent) && !agent.inbox?.nextStep?.some(message => !passiveInput(message))
    }
    return (async function* afterImageResults() {
      // A background bookkeeping event can advance the journal during the read.
      for (let attempt = 0; attempt < 2; attempt++) {
        const observed = session.seq
        let request
        try { request = await currentImageRequest(session) } catch { /* A journal read failure cannot prove completion. */ }
        options.signal?.throwIfAborted()
        if (!canComplete() || request?.messageId !== claim.messageId) break
        if (session.seq !== observed) continue
        if (completedImageBatch(request)) {
          // Native siblings and any enclosing program have committed. The cards are the reply.
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        break
      }
      yield* next()
    })()
  }, { prepend: true })
  ctx.effect(() => () => {
    offClaim?.(); offEnd?.(); offDisposed?.(); offPrompt?.(); offComplete?.()
    for (const agent of mounted.keys()) unmount(agent)
  }, 'ds-bot: image generation')
}
