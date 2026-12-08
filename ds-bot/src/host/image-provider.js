// Image response handling adapted from OpenMausBot. See NOTICE for the source.
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
export const MAX_IMAGE_REFERENCES = 4
export const MAX_IMAGE_REFERENCE_BYTES = MAX_IMAGE_BYTES
export const MAX_TOTAL_IMAGE_REFERENCE_BYTES = 10 * 1024 * 1024
const MAX_BASE64_CHARS = Math.ceil(MAX_IMAGE_BYTES / 3) * 4
const MAX_RESPONSE_BYTES = 15 * 1024 * 1024
const MAX_MODEL_RESPONSE_BYTES = 1024 * 1024
const GENERATION_MS = 120_000
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff])
const IMAGE_EXTENSIONS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }

export const imageFailure = (message, code = 'bot/refused') => Object.assign(new Error(message), { code })
export const validImageModel = value => typeof value === 'string' && value.length <= 200 && /^[a-z0-9][a-z0-9_./:@-]*$/i.test(value)

export function imageApiUrls(baseUrl) {
  let url
  try { url = new URL(baseUrl) } catch { /* Rejected below with the same safe message. */ }
  if (url?.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw imageFailure('Enter an HTTPS image API URL without credentials, a query or a fragment.', 'bot/invalid')
  }
  const path = url.pathname.replace(/\/+$/, '').replace(/\/(?:images\/(?:generations|edits)|models)$/, '') || '/v1'
  const base = `${url.origin}${path}`
  return { base, generate: `${base}/images/generations`, edit: `${base}/images/edits`, models: `${base}/models` }
}

export function rasterMime(bytes) {
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return 'image/png'
  if (bytes.subarray(0, 3).equals(JPEG_SIGNATURE)) return 'image/jpeg'
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
}

export async function readImageReferenceBytes(attachments, ref, signal) {
  if (!Number.isSafeInteger(ref.bytes) || ref.bytes <= 0 || ref.bytes > MAX_IMAGE_REFERENCE_BYTES) return undefined
  const chunks = []
  let length = 0
  for await (const chunk of attachments.readFileStream(ref, signal)) {
    signal?.throwIfAborted()
    length += chunk.byteLength
    if (length > ref.bytes) return undefined
    chunks.push(chunk)
  }
  return length === ref.bytes ? Buffer.concat(chunks, length) : undefined
}

export function decodeGeneratedImage(input) {
  if (typeof input !== 'string' || input.length > MAX_BASE64_CHARS + 128) throw imageFailure('The image response is missing or too large.')
  const encoded = input.trim().replace(/^data:image\/(?:png|jpeg|webp);base64,/i, '').replace(/\s/g, '')
  if (!encoded || encoded.length > MAX_BASE64_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 === 1) {
    throw imageFailure('The image response is invalid or too large.')
  }
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length > MAX_IMAGE_BYTES) throw imageFailure('The image response is too large.')
  const mime = rasterMime(bytes)
  if (!mime) throw imageFailure('The provider did not return a supported image (PNG, JPEG or WebP).')
  return { bytes, mime }
}

async function readBoundedJson(response, maxBytes) {
  const body = response.body
  if (!body || Number(response.headers.get('content-length')) > maxBytes) {
    await body?.cancel().catch(() => {})
    throw imageFailure('The image API response was empty or too large.')
  }
  const chunks = []
  const reader = body.getReader()
  let count = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      count += value.byteLength
      if (count > maxBytes) {
        await reader.cancel().catch(() => {})
        throw imageFailure('The image API response was too large.')
      }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  try { return JSON.parse(Buffer.concat(chunks, count).toString('utf8')) }
  catch { throw imageFailure('The image API did not return a valid JSON response.') }
}

function requestSignal(signal, timeout) {
  const deadline = AbortSignal.timeout(timeout)
  return signal ? AbortSignal.any([signal, deadline]) : deadline
}

function editForm(fields, images) {
  if (images.length > MAX_IMAGE_REFERENCES) throw imageFailure('Use at most four reference images.')
  const form = new FormData()
  for (const [name, value] of Object.entries(fields)) form.append(name, String(value))
  const field = images.length === 1 ? 'image' : 'image[]'
  let total = 0
  for (const [index, image] of images.entries()) {
    const { bytes, mediaType } = image ?? {}
    if (!Buffer.isBuffer(bytes) || !mediaType || rasterMime(bytes) !== mediaType) {
      throw imageFailure('Use PNG, JPEG or WebP reference images.')
    }
    total += bytes.byteLength
    if (bytes.byteLength > MAX_IMAGE_REFERENCE_BYTES || total > MAX_TOTAL_IMAGE_REFERENCE_BYTES) {
      throw imageFailure('Reference images must be at most 10 MiB in total.')
    }
    form.append(field, new Blob([bytes], { type: mediaType }), `reference-${index + 1}.${IMAGE_EXTENSIONS[mediaType]}`)
  }
  return form
}

export async function requestImage({ baseUrl, model, key, prompt, responseFormat, images = [], supportsEdits, signal, fetch = globalThis.fetch }) {
  const { generate, edit } = imageApiUrls(baseUrl)
  signal?.throwIfAborted()
  if (!Array.isArray(images)) throw imageFailure('Provide reference images as a list.')
  const editing = images.length > 0
  if (editing && supportsEdits !== true) throw imageFailure('The selected custom image model is not configured for image editing.')
  if (!validImageModel(model) || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 4000) {
    throw imageFailure('Choose an image model and provide a prompt of up to 4000 characters.', 'bot/invalid')
  }
  const fields = { model, prompt, n: 1, ...(responseFormat === 'b64_json' ? { response_format: responseFormat } : {}) }
  const body = editing ? editForm(fields, images) : JSON.stringify(fields)
  const timeout = requestSignal(signal, GENERATION_MS)
  try {
    const response = await fetch(editing ? edit : generate, {
      method: 'POST', redirect: 'error', signal: timeout,
      headers: { accept: 'application/json', authorization: `Bearer ${key}`, ...(!editing && { 'content-type': 'application/json' }) },
      body,
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      if (response.status === 401 || response.status === 403) throw imageFailure('The image provider refused access. Check the API key and model.')
      if (response.status === 402) throw imageFailure('The image provider reports insufficient balance.')
      if (response.status === 429) throw imageFailure('The image provider is rate limited.')
      throw imageFailure('The image provider could not generate the image.')
    }
    const answer = await readBoundedJson(response, MAX_RESPONSE_BYTES)
    const encoded = Array.isArray(answer?.data) ? answer.data[0]?.b64_json : undefined
    if (typeof encoded !== 'string') throw imageFailure('The image provider must return the image as Base64.')
    return decodeGeneratedImage(encoded)
  } catch (error) {
    signal?.throwIfAborted()
    if (timeout.aborted) throw imageFailure('The image request timed out. Check provider usage before requesting it again.')
    if (error?.code === 'bot/refused') throw error
    throw imageFailure('Could not connect to the image provider. Check provider usage before requesting it again.')
  }
}

export async function checkImageModel({ baseUrl, model, key, signal, fetch = globalThis.fetch }) {
  const { models } = imageApiUrls(baseUrl)
  const check = requestSignal(signal, 12_000)
  try {
    const response = await fetch(models, {
      method: 'GET', redirect: 'error', signal: check,
      headers: { accept: 'application/json', authorization: `Bearer ${key}` },
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      if (response.status === 404 || response.status === 405) return { ok: false, verifiedModel: false, message: 'This provider does not offer a model list. Use a test image to verify generation.' }
      if (response.status === 401 || response.status === 403) return { ok: false, message: 'The image provider refused access. Check the API key and model.' }
      return { ok: false, message: 'The image provider could not return a model list.' }
    }
    const answer = await readBoundedJson(response, MAX_MODEL_RESPONSE_BYTES)
    if (!Array.isArray(answer?.data)) return { ok: false, message: 'The image provider could not return a model list.' }
    const verifiedModel = answer.data.some(entry => entry?.id === model)
    return verifiedModel ? { ok: true, verifiedModel } : { ok: true, verifiedModel, message: 'The provider responded but did not list this model.' }
  } catch {
    signal?.throwIfAborted()
    return { ok: false, message: 'Could not connect to the image provider.' }
  }
}
